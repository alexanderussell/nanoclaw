/**
 * iMessage channel adapter for NanoClaw.
 *
 * Reads incoming messages by polling ~/Library/Messages/chat.db (SQLite, read-only).
 * Sends outgoing messages via osascript (AppleScript → Messages.app).
 * Requires Full Disk Access for the terminal running NanoClaw.
 *
 * JID format: imsg:<chat_identifier>
 *   - DMs: imsg:+15551234567 or imsg:user@icloud.com
 *   - Groups: imsg:chat123456789
 *
 * Only runs on macOS (process.platform === 'darwin').
 */

import Database from 'better-sqlite3';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { registerChannel, type ChannelOpts } from './registry.js';
import type { Channel, NewMessage } from '../types.js';

const execFileAsync = promisify(execFile);

const POLL_INTERVAL_MS = 2000;
const SEND_TIMEOUT_MS = 10_000;
const WATERMARK_PATH = path.join(
  os.homedir(),
  '.config/nanoclaw/imessage-watermark.txt',
);

interface RawMessage {
  ROWID: number;
  text: string | null;
  attributedBody: Buffer | null;
  sender_id: string | null;
  chat_identifier: string;
  date: number; // macOS Core Data timestamp (nanoseconds since 2001-01-01)
}

/**
 * Load the sender allowlist from disk. Returns null if no allowlist is configured
 * (fail-open — NanoClaw core handles the primary allowlist, this is defense-in-depth).
 */
function loadAllowlist(): Set<string> | null {
  const allowlistPath = path.join(
    os.homedir(),
    '.config/nanoclaw/sender-allowlist.json',
  );
  try {
    const raw = JSON.parse(fs.readFileSync(allowlistPath, 'utf-8'));
    // Extract iMessage-specific allowed senders from the chats config
    const allowed = new Set<string>();
    if (raw.chats) {
      for (const [jid, config] of Object.entries(raw.chats)) {
        if (jid.startsWith('imsg:') && (config as any).allow) {
          const allowList = (config as any).allow;
          if (Array.isArray(allowList)) {
            allowList.forEach((s: string) => allowed.add(s));
          }
        }
      }
    }
    // Also check for a default allow-all
    if (raw.default?.allow === '*') return null; // fail-open
    return allowed.size > 0 ? allowed : new Set();
  } catch {
    return null; // No allowlist file — fail-open
  }
}

/**
 * Decode NSAttributedString binary plist to extract plain text.
 * macOS Ventura+ may store message text in attributedBody instead of the text column.
 */
function decodeAttributedBody(blob: Buffer | null): string | null {
  if (!blob) return null;
  // NSAttributedString binary plist — extract the string value using a simple heuristic.
  // A full decode would require plist parsing; this handles the common case.
  const str = blob.toString('utf-8');
  const match = str.match(/NSString\x00.*?\x00(.+?)(?:\x00|\x04)/s);
  return match?.[1]?.trim() ?? null;
}

/**
 * Convert macOS Core Data timestamp to ISO string.
 * macOS stores timestamps as nanoseconds since Mac epoch (2001-01-01 00:00:00 UTC).
 */
function macTimestampToISO(macTimestamp: number): string {
  const MAC_EPOCH_OFFSET = 978307200; // seconds between Unix and Mac epoch
  const unixSeconds = macTimestamp / 1_000_000_000 + MAC_EPOCH_OFFSET;
  return new Date(unixSeconds * 1000).toISOString();
}

/**
 * Read persisted watermark from disk so daemon restarts don't replay old messages.
 */
function readWatermark(): number {
  try {
    const text = fs.readFileSync(WATERMARK_PATH, 'utf-8').trim();
    const val = parseInt(text, 10);
    return isNaN(val) ? 0 : val;
  } catch {
    return 0;
  }
}

/**
 * Persist watermark to disk.
 */
function writeWatermark(rowid: number): void {
  try {
    fs.mkdirSync(path.dirname(WATERMARK_PATH), { recursive: true });
    fs.writeFileSync(WATERMARK_PATH, String(rowid), 'utf-8');
  } catch {
    // Non-fatal — worst case we replay a few messages on restart
  }
}

class IMessageChannel implements Channel {
  readonly name = 'imessage';
  private chatDb: Database.Database;
  private watermark: number;
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly onMessage: ChannelOpts['onMessage'];
  private readonly onChatMetadata: ChannelOpts['onChatMetadata'];
  private readonly allowlist: Set<string> | null;

  constructor(opts: ChannelOpts) {
    this.onMessage = opts.onMessage;
    this.onChatMetadata = opts.onChatMetadata;

    const chatDbPath = path.join(os.homedir(), 'Library/Messages/chat.db');
    this.chatDb = new Database(chatDbPath, { readonly: true });
    this.chatDb.pragma('busy_timeout = 3000');

    this.allowlist = loadAllowlist();
    this.watermark = readWatermark();
  }

  async connect(): Promise<void> {
    // If no persisted watermark, initialize to current max ROWID
    if (this.watermark === 0) {
      const row = this.chatDb
        .prepare('SELECT MAX(ROWID) as maxId FROM message')
        .get() as { maxId: number | null } | undefined;
      this.watermark = row?.maxId ?? 0;
      writeWatermark(this.watermark);
    }

    this.pollTimer = setInterval(() => {
      try {
        this.poll();
      } catch (err) {
        console.error('[imessage] Poll error (will retry):', err);
      }
    }, POLL_INTERVAL_MS);

    console.log(
      `[imessage] Connected — polling chat.db every ${POLL_INTERVAL_MS}ms (watermark: ${this.watermark})`,
    );
  }

  private poll(): void {
    const messages = this.chatDb
      .prepare(
        `
      SELECT m.ROWID, m.text, m.attributedBody,
             h.id as sender_id,
             c.chat_identifier,
             m.date
      FROM message m
      JOIN chat_message_join cmj ON m.ROWID = cmj.message_id
      JOIN chat c ON cmj.chat_id = c.ROWID
      LEFT JOIN handle h ON m.handle_id = h.ROWID
      WHERE m.ROWID > ? AND m.is_from_me = 0
      ORDER BY m.ROWID ASC
      LIMIT 50
    `,
      )
      .all(this.watermark) as RawMessage[];

    for (const msg of messages) {
      this.watermark = msg.ROWID;

      const senderId = msg.sender_id || msg.chat_identifier;

      // Defense-in-depth: check allowlist in adapter
      if (this.allowlist && !this.allowlist.has(senderId)) {
        continue;
      }

      const text =
        msg.text || decodeAttributedBody(msg.attributedBody) || '';
      if (!text.trim()) continue;

      const jid = `imsg:${msg.chat_identifier}`;
      const timestamp = macTimestampToISO(msg.date);
      const isGroup = msg.chat_identifier.startsWith('chat');

      const newMessage: NewMessage = {
        id: `imsg-${msg.ROWID}`,
        chat_jid: jid,
        sender: senderId,
        sender_name: senderId, // Best we can get from chat.db
        content: text,
        timestamp,
      };

      // Report chat metadata for group discovery
      this.onChatMetadata(jid, timestamp, undefined, 'imessage', isGroup);
      this.onMessage(jid, newMessage);
    }

    // Persist watermark after processing batch
    if (messages.length > 0) {
      writeWatermark(this.watermark);
    }
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    const recipient = jid.replace('imsg:', '');

    // Validate recipient format to prevent AppleScript injection
    const isPhone = /^\+?[\d]+$/.test(recipient);
    const isEmail =
      /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(recipient);
    const isGroupChat = recipient.startsWith('chat');

    if (!isPhone && !isEmail && !isGroupChat) {
      console.error(`[imessage] Invalid recipient format: ${recipient}`);
      return;
    }

    // Use temp file to avoid AppleScript string injection
    const tmpFile = path.join(os.tmpdir(), `nigel-msg-${Date.now()}.txt`);
    fs.writeFileSync(tmpFile, text, 'utf-8');

    try {
      if (isGroupChat) {
        // Group chat: send to chat by name/ID
        await execFileAsync(
          'osascript',
          [
            '-e',
            `
          set msgText to read POSIX file "${tmpFile}" as «class utf8»
          tell application "Messages"
            set targetChat to chat id "${recipient}"
            send msgText to targetChat
          end tell
        `,
          ],
          { timeout: SEND_TIMEOUT_MS },
        );
      } else {
        // DM: send to participant
        await execFileAsync(
          'osascript',
          [
            '-e',
            `
          set msgText to read POSIX file "${tmpFile}" as «class utf8»
          tell application "Messages"
            set targetService to 1st account whose service type = iMessage
            set targetBuddy to participant "${recipient}" of targetService
            send msgText to targetBuddy
          end tell
        `,
          ],
          { timeout: SEND_TIMEOUT_MS },
        );
      }
    } catch (err) {
      console.error(`[imessage] Failed to send to ${recipient}:`, err);
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup failure
      }
    }
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith('imsg:');
  }

  isConnected(): boolean {
    return this.pollTimer !== null;
  }

  async disconnect(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.chatDb.close();
    console.log('[imessage] Disconnected');
  }
}

// Self-register: only activate on macOS with accessible chat.db
registerChannel('imessage', (opts) => {
  if (process.platform !== 'darwin') {
    return null;
  }

  const chatDbPath = path.join(os.homedir(), 'Library/Messages/chat.db');
  try {
    // Verify chat.db is accessible (requires Full Disk Access)
    const testDb = new Database(chatDbPath, { readonly: true });
    testDb.close();
    return new IMessageChannel(opts);
  } catch {
    console.warn(
      '[imessage] chat.db not accessible — grant Full Disk Access to your terminal app',
    );
    return null;
  }
});
