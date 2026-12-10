import fs from 'fs';
import path from 'path';

import {
  Attachment,
  Client,
  Events,
  GatewayIntentBits,
  Message,
  MessageFlags,
  MessageReaction,
  PartialMessageReaction,
  PartialUser,
  Partials,
  TextChannel,
  User,
} from 'discord.js';

import { ASSISTANT_NAME, RECEIVED_MEDIA_MAX_AGE_MS, TRIGGER_PATTERN } from '../config.js';
import { resolveGroupIpcPath } from '../group-folder.js';
import { logger } from '../logger.js';
import {
  describeAudio,
  downloadImage,
  findMediaLinks,
  makeImagePreview,
  pruneOldFiles,
  resolveGifPage,
  titleFromSlug,
  transcribeAudio,
} from '../media.js';
import {
  Channel,
  OnChatMetadata,
  OnInboundMessage,
  RegisteredGroup,
} from '../types.js';

export interface DiscordChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
  /** Called after the bot posts a message (for searchable history). */
  onOutgoing?: (jid: string, messageId: string, text: string, fileCount: number) => void;
}

const CONTAINER_RECEIVED_DIR = '/workspace/ipc/received';
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const FRAMES_NOTE = 'frames from the animation, in order left-to-right, top-to-bottom';

/** Make a downloaded file readable by the container's node user (uid 1000). */
function chownForContainer(p: string): void {
  if (process.getuid?.() === 0) {
    try {
      fs.chownSync(p, 1000, 1000);
    } catch {
      /* best-effort */
    }
  }
}

function safeFileName(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
}

/** One-line preview of a message for reaction context. */
export function messageSnippet(
  content: string | null | undefined,
  attachmentCount: number,
  botId?: string,
): string {
  let text = (content || '').replace(/\s+/g, ' ').trim();
  if (botId) text = text.replace(new RegExp(`<@!?${botId}>`, 'g'), '').trim();
  if (!text) return attachmentCount > 0 ? '[attachment]' : '(no text)';
  return text.length > 100 ? `${text.slice(0, 100)}…` : text;
}

/** Content stored for a reaction event (shown to the agent as context). */
export function formatReactionContent(opts: {
  emoji: string;
  targetIsBot: boolean;
  targetAuthor: string;
  snippet: string;
}): string {
  const whose = opts.targetIsBot ? 'your message' : `${opts.targetAuthor}'s message`;
  return `[Reaction] ${opts.emoji} on ${whose}: "${opts.snippet}"`;
}

export class DiscordChannel implements Channel {
  name = 'discord';

  private client: Client | null = null;
  private opts: DiscordChannelOpts;
  private botToken: string;
  /**
   * Per-channel processing chain. Messages are stored in arrival order even
   * when one of them takes a while (voice transcription, GIF download): the
   * message loop reads by timestamp cursor, so storing a slow message after a
   * faster, newer one would make the loop skip it.
   */
  private channelChains = new Map<string, Promise<void>>();
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(botToken: string, opts: DiscordChannelOpts) {
    this.botToken = botToken;
    this.opts = opts;
  }

  private enqueue(channelId: string, work: () => Promise<void>): Promise<void> {
    const prev = this.channelChains.get(channelId) ?? Promise.resolve();
    const next = prev.then(work).catch((err) => {
      logger.error({ channelId, err }, 'Discord event handling failed');
    });
    this.channelChains.set(channelId, next);
    // Drop the reference once idle so the map doesn't grow forever.
    void next.then(() => {
      if (this.channelChains.get(channelId) === next) this.channelChains.delete(channelId);
    });
    return next;
  }

  async connect(): Promise<void> {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessageReactions,
      ],
      // Message/Reaction/User partials let us see reactions on messages that
      // were sent before the bot started (not in the cache).
      partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
    });

    this.client.on(Events.MessageCreate, (message: Message) => {
      // Ignore bot messages (including own)
      if (message.author.bot) return;
      return this.enqueue(message.channelId, () => this.handleMessage(message));
    });

    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      if (user.bot) return;
      return this.enqueue(reaction.message.channelId, () =>
        this.handleReaction(reaction, user),
      );
    });

    // Handle errors gracefully
    this.client.on(Events.Error, (err) => {
      logger.error({ err: err.message }, 'Discord client error');
    });

    this.startPruning();

    return new Promise<void>((resolve) => {
      this.client!.once(Events.ClientReady, (readyClient) => {
        logger.info(
          { username: readyClient.user.tag, id: readyClient.user.id },
          'Discord bot connected',
        );
        console.log(`\n  Discord bot: ${readyClient.user.tag}`);
        console.log(
          `  Use /chatid command or check channel IDs in Discord settings\n`,
        );
        resolve();
      });

      this.client!.login(this.botToken);
    });
  }

  /** Delete downloaded media older than RECEIVED_MEDIA_MAX_AGE_MS (daily). */
  private startPruning(): void {
    const prune = () => {
      for (const group of Object.values(this.opts.registeredGroups())) {
        try {
          const dir = path.join(resolveGroupIpcPath(group.folder), 'received');
          const n = pruneOldFiles(dir, RECEIVED_MEDIA_MAX_AGE_MS);
          if (n > 0) logger.info({ group: group.folder, removed: n }, 'Pruned old received media');
        } catch {
          /* invalid folder — ignore */
        }
      }
    };
    prune();
    this.pruneTimer = setInterval(prune, 24 * 60 * 60 * 1000);
    this.pruneTimer.unref?.();
  }

  private async handleMessage(message: Message): Promise<void> {
    const channelId = message.channelId;
    const chatJid = `dc:${channelId}`;
    let content = message.content;
    const timestamp = message.createdAt.toISOString();
    const senderName =
      message.member?.displayName ||
      message.author.displayName ||
      message.author.username;
    const sender = message.author.id;
    const msgId = message.id;

    // Determine chat name
    let chatName: string;
    if (message.guild) {
      const textChannel = message.channel as TextChannel;
      chatName = `${message.guild.name} #${textChannel.name}`;
    } else {
      chatName = senderName;
    }

    // Handle reply context — include who the user is replying to.
    // This must run BEFORE mention/reply detection so that the trigger
    // prepended below still lands at the start of the final string.
    let isReplyToBot = false;
    if (message.reference?.messageId) {
      try {
        const repliedTo = await message.channel.messages.fetch(
          message.reference.messageId,
        );
        const replyAuthor =
          repliedTo.member?.displayName ||
          repliedTo.author.displayName ||
          repliedTo.author.username;
        content = `[Reply to ${replyAuthor}] ${content}`;
        // Check if the user is replying to one of the bot's messages
        if (this.client?.user && repliedTo.author.id === this.client.user.id) {
          isReplyToBot = true;
        }
      } catch {
        // Referenced message may have been deleted
      }
    }

    // Translate Discord @bot mentions and direct replies into TRIGGER_PATTERN format.
    // Discord mentions look like <@botUserId> — these won't match
    // TRIGGER_PATTERN (e.g., ^@Andy\b), so we prepend the trigger
    // when the bot is @mentioned or directly replied to.
    if (this.client?.user) {
      const botId = this.client.user.id;
      const isBotMentioned =
        message.mentions.users.has(botId) ||
        content.includes(`<@${botId}>`) ||
        content.includes(`<@!${botId}>`);

      if (isBotMentioned || isReplyToBot) {
        // Strip the <@botId> mention to avoid visual clutter
        content = content
          .replace(new RegExp(`<@!?${botId}>`, 'g'), '')
          .trim();
        // Prepend trigger so TRIGGER_PATTERN matches at the start.
        // At this point content may be "[Reply to X] message" so we
        // always prepend rather than checking TRIGGER_PATTERN first.
        if (!TRIGGER_PATTERN.test(content)) {
          content = `@${ASSISTANT_NAME} ${content}`;
        }
      }
    }

    // Store chat metadata for discovery
    this.opts.onChatMetadata(chatJid, timestamp, chatName);

    // Only deliver messages for registered groups; ignore unregistered channels.
    const group = this.opts.registeredGroups()[chatJid];
    if (!group) {
      logger.debug(
        { chatJid, chatName },
        'Message from unregistered Discord channel, ignoring',
      );
      return;
    }

    const receivedDir = path.join(resolveGroupIpcPath(group.folder), 'received');
    const mediaLines: string[] = [];

    // Attachments: images/files downloaded for the agent; voice/audio/video transcribed.
    if (message.attachments.size > 0) {
      fs.mkdirSync(receivedDir, { recursive: true });
      const isVoiceMessage = message.flags?.has?.(MessageFlags.IsVoiceMessage) ?? false;
      for (const att of message.attachments.values()) {
        mediaLines.push(await this.processAttachment(att, msgId, receivedDir, isVoiceMessage));
      }
    }

    // GIF picker links (Tenor/Klipy/Giphy) and pasted image URLs.
    const links = findMediaLinks(message.content || '');
    if (links.length > 0) {
      fs.mkdirSync(receivedDir, { recursive: true });
      for (let i = 0; i < links.length; i++) {
        const line = await this.processMediaLink(
          links[i].url,
          links[i].kind,
          `${msgId}-link${i + 1}`,
          receivedDir,
        );
        if (line) mediaLines.push(line);
      }
    }

    if (mediaLines.length > 0) {
      content = content ? `${content}\n${mediaLines.join('\n')}` : mediaLines.join('\n');
    }

    // Deliver message — startMessageLoop() will pick it up
    this.opts.onMessage(chatJid, {
      id: msgId,
      chat_jid: chatJid,
      sender,
      sender_name: senderName,
      content,
      timestamp,
      is_from_me: false,
    });

    logger.info(
      { chatJid, chatName, sender: senderName, media: mediaLines.length },
      'Discord message stored',
    );
  }

  private async processAttachment(
    att: Attachment,
    msgId: string,
    receivedDir: string,
    isVoiceMessage: boolean,
  ): Promise<string> {
    const contentType = att.contentType || '';
    const name = att.name || 'attachment';
    const isAudio = contentType.startsWith('audio/') || isVoiceMessage;
    const isVideo = contentType.startsWith('video/');

    if (att.size > MAX_ATTACHMENT_BYTES) {
      return `[File too large: ${name} (${(att.size / 1024 / 1024).toFixed(1)} MB)]`;
    }

    const safeName = `${msgId}-${safeFileName(name)}`;
    const hostPath = path.join(receivedDir, safeName);
    const containerPath = `${CONTAINER_RECEIVED_DIR}/${safeName}`;
    try {
      const resp = await fetch(att.url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      fs.writeFileSync(hostPath, Buffer.from(await resp.arrayBuffer()));
      chownForContainer(hostPath);
    } catch (err) {
      logger.warn({ name, err }, 'Failed to download Discord attachment');
      if (isVoiceMessage) return '[Voice message — download failed]';
      return `[Attachment download failed: ${name}]`;
    }

    if (isAudio || isVideo) {
      const transcript = await transcribeAudio(hostPath);
      const kind = isVoiceMessage ? 'Voice message' : isVideo ? 'Video' : 'Audio';
      const line = describeAudio(kind, name, transcript, att.duration);
      if (isVideo) {
        // Keep videos: the agent may want to pull frames out of them.
        return `${line.slice(0, -1)} → ${containerPath}]`;
      }
      // The raw audio isn't useful to the agent once transcribed.
      try { fs.unlinkSync(hostPath); } catch { /* ignore */ }
      return line;
    }

    if (contentType.startsWith('image/')) {
      if (/^image\/(gif|webp|apng|png)$/.test(contentType)) {
        const preview = await this.previewIfAnimated(hostPath, `${safeName}.preview.png`, receivedDir);
        if (preview) return `[Animated image: ${name} → ${preview} (${FRAMES_NOTE})]`;
      }
      return `[Image: ${name} → ${containerPath}]`;
    }

    return `[File: ${name} → ${containerPath}]`;
  }

  /**
   * If the image is animated, write a contact-sheet PNG and return its
   * container path; otherwise return null (caller uses the original).
   */
  private async previewIfAnimated(
    hostPath: string,
    previewName: string,
    receivedDir: string,
  ): Promise<string | null> {
    const previewHost = path.join(receivedDir, previewName);
    const result = await makeImagePreview(hostPath, previewHost);
    if (!result) return null;
    if (!result.animated) {
      try { fs.unlinkSync(previewHost); } catch { /* ignore */ }
      return null;
    }
    chownForContainer(previewHost);
    return `${CONTAINER_RECEIVED_DIR}/${previewName}`;
  }

  private async processMediaLink(
    url: string,
    kind: 'gif-page' | 'direct-image',
    baseName: string,
    receivedDir: string,
  ): Promise<string | null> {
    let mediaUrl = url;
    let title = '';
    if (kind === 'gif-page') {
      const resolved = await resolveGifPage(url);
      if (!resolved) {
        const slugTitle = titleFromSlug(url);
        return slugTitle ? `[GIF: "${slugTitle}" (couldn't load the image)]` : null;
      }
      mediaUrl = resolved.mediaUrl;
      title = resolved.title;
    }

    const img = await downloadImage(mediaUrl);
    if (!img) {
      if (kind === 'gif-page') return `[GIF: "${title}" (couldn't load the image)]`;
      return null; // plain link that isn't actually an image — leave it alone
    }

    const fileName = `${baseName}.${img.ext}`;
    const hostPath = path.join(receivedDir, fileName);
    fs.writeFileSync(hostPath, img.data);
    chownForContainer(hostPath);

    const preview =
      img.ext === 'gif' || img.ext === 'webp' || img.ext === 'png'
        ? await this.previewIfAnimated(hostPath, `${baseName}.preview.png`, receivedDir)
        : null;
    const label = kind === 'gif-page' || preview ? 'GIF' : 'Image';
    const titlePart = title ? ` "${title}"` : '';
    if (preview) return `[${label}${titlePart} → ${preview} (${FRAMES_NOTE})]`;
    return `[${label}${titlePart} → ${CONTAINER_RECEIVED_DIR}/${fileName}]`;
  }

  private async handleReaction(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
  ): Promise<void> {
    const chatJid = `dc:${reaction.message.channelId}`;
    const group = this.opts.registeredGroups()[chatJid];
    if (!group) return;

    try {
      if (reaction.partial) reaction = await reaction.fetch();
      if (reaction.message.partial) await reaction.message.fetch();
      if (user.partial) user = await user.fetch();
    } catch (err) {
      logger.debug({ chatJid, err }, 'Could not fetch partial reaction data');
      return;
    }
    if (user.bot) return;

    const msg = reaction.message;
    const botId = this.client?.user?.id;
    const reactorMember = msg.guild?.members.cache.get(user.id);
    const reactorName = reactorMember?.displayName || user.displayName || user.username || 'someone';
    const targetAuthor =
      msg.member?.displayName || msg.author?.displayName || msg.author?.username || 'someone';
    const emoji = reaction.emoji.id
      ? `:${reaction.emoji.name ?? 'emoji'}:`
      : reaction.emoji.name ?? '?';

    const content = formatReactionContent({
      emoji,
      targetIsBot: !!botId && msg.author?.id === botId,
      targetAuthor,
      snippet: messageSnippet(msg.content, msg.attachments?.size ?? 0, botId),
    });

    this.opts.onMessage(chatJid, {
      // Stable id: re-adding the same reaction replaces instead of duplicating.
      id: `reaction-${msg.id}-${user.id}-${reaction.emoji.id ?? reaction.emoji.name}`,
      chat_jid: chatJid,
      sender: user.id,
      sender_name: reactorName,
      content,
      timestamp: new Date().toISOString(),
      is_from_me: false,
      is_context_only: true,
    });
    logger.info({ chatJid, reactor: reactorName, emoji }, 'Discord reaction stored');
  }

  async sendMessage(jid: string, text: string, files?: string[]): Promise<void> {
    if (!this.client) {
      logger.warn('Discord client not initialized');
      return;
    }

    try {
      const channelId = jid.replace(/^dc:/, '');
      const channel = await this.client.channels.fetch(channelId);

      if (!channel || !('send' in channel)) {
        logger.warn({ jid }, 'Discord channel not found or not text-based');
        return;
      }

      const textChannel = channel as TextChannel;

      // Extract image URLs and strip them from the text
      const IMAGE_URL_RE = /(https?:\/\/\S+\.(?:jpg|jpeg|png|gif|webp)(?:\?\S*)?)/gi;
      const imageUrls = [...text.matchAll(IMAGE_URL_RE)].map((m) => m[0]);
      const cleanText = text.replace(IMAGE_URL_RE, '').replace(/\n{3,}/g, '\n\n').trim();

      const MAX_LENGTH = 2000;

      // Merge file-path attachments with extracted image URLs
      // discord.js accepts both absolute file paths and URLs in the files array
      const allFiles = [...(files ?? []), ...imageUrls];

      let firstSent: { id: string } | undefined;
      if (allFiles.length > 0) {
        // Send first chunk with all attachments
        const firstChunk = cleanText.slice(0, MAX_LENGTH) || undefined;
        firstSent = await textChannel.send({ content: firstChunk, files: allFiles });
        // Send any remaining text as plain follow-up messages
        for (let i = MAX_LENGTH; i < cleanText.length; i += MAX_LENGTH) {
          await textChannel.send(cleanText.slice(i, i + MAX_LENGTH));
        }
      } else {
        // Text-only path
        if (cleanText.length <= MAX_LENGTH) {
          firstSent = await textChannel.send(cleanText);
        } else {
          for (let i = 0; i < cleanText.length; i += MAX_LENGTH) {
            const sent = await textChannel.send(cleanText.slice(i, i + MAX_LENGTH));
            firstSent ??= sent;
          }
        }
      }
      try {
        this.opts.onOutgoing?.(jid, firstSent?.id ?? `out-${Date.now()}`, text, files?.length ?? 0);
      } catch (err) {
        logger.warn({ jid, err }, 'Failed to record outgoing message');
      }
      logger.info({ jid, length: text.length, images: imageUrls.length, attachments: files?.length ?? 0 }, 'Discord message sent');
    } catch (err) {
      logger.error({ jid, err }, 'Failed to send Discord message');
    }
  }

  isConnected(): boolean {
    return this.client !== null && this.client.isReady();
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith('dc:');
  }

  async disconnect(): Promise<void> {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.client) {
      this.client.destroy();
      this.client = null;
      logger.info('Discord bot stopped');
    }
  }

  async setTyping(jid: string, isTyping: boolean): Promise<void> {
    if (!this.client || !isTyping) return;
    try {
      const channelId = jid.replace(/^dc:/, '');
      const channel = await this.client.channels.fetch(channelId);
      if (channel && 'sendTyping' in channel) {
        await (channel as TextChannel).sendTyping();
      }
    } catch (err) {
      logger.debug({ jid, err }, 'Failed to send Discord typing indicator');
    }
  }
}
