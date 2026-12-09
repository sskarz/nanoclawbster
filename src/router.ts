import { Channel, NewMessage } from './types.js';

export function escapeXml(s: string): string {
  if (!s) return '';
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatMessages(messages: NewMessage[]): string {
  const lines = messages.map((m) => {
    // Include sender_id so the agent can distinguish users with the same
    // display name (e.g. two Discord users both named "sans").
    const senderAttr = m.sender && m.sender !== m.sender_name
      ? `sender="${escapeXml(m.sender_name)}" sender_id="${escapeXml(m.sender)}"`
      : `sender="${escapeXml(m.sender_name)}"`;
    return `<message ${senderAttr} time="${m.timestamp}">${escapeXml(m.content)}</message>`;
  });
  return `<messages>\n${lines.join('\n')}\n</messages>`;
}

/** Messages that may wake the agent (everything except context-only events). */
export function actionableMessages(messages: NewMessage[]): NewMessage[] {
  return messages.filter((m) => !m.is_context_only);
}

/**
 * True for raw API error text ("API Error: …") that the agent SDK can return
 * as a turn's result. It must never be posted to a chat verbatim.
 */
export function isRawApiError(text: string): boolean {
  return /^\s*API Error\b/.test(text);
}

export function stripInternalTags(text: string): string {
  return text.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
}

export function formatOutbound(rawText: string): string {
  const text = stripInternalTags(rawText);
  if (!text) return '';
  return text;
}

export function findChannel(
  channels: Channel[],
  jid: string,
): Channel | undefined {
  return channels.find((c) => c.ownsJid(jid));
}
