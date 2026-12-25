import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Database from "better-sqlite3";
import { tmpdir } from "os";
import { join } from "path";
import { unlinkSync } from "fs";
import { vi } from "vitest";
import { runMigrationsUp } from "../../src/infra/db/migrate.js";
import { SqliteReminderRepository } from "../../src/infra/db/sqlite-reminder-repository.js";
import { FireDueReminders } from "../../src/app/use-cases/fire-due-reminders.js";
import { ResolveReminder } from "../../src/app/use-cases/resolve-reminder.js";
import { Reminder } from "../../src/domain/reminder.js";
import type { TelegramGateway } from "../../src/app/ports/telegram-gateway.js";
import type { SourceSnapshot } from "../../src/domain/value-objects/source-snapshot.js";

const dbPath = join(tmpdir(), `test-durability-${Date.now()}.db`);
const OWNER_CHAT_ID = 777;

let db: Database.Database;
let repo: SqliteReminderRepository;

function makeFakeGateway(): TelegramGateway {
  return {
    sendReminder: vi.fn().mockResolvedValue({ messageId: 99 }),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    editMessageToPlaceholder: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue(undefined),
  };
}

beforeAll(() => {
  db = new Database(dbPath);
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");
  runMigrationsUp(db);
  repo = new SqliteReminderRepository(db);
  db.prepare(
    `INSERT OR REPLACE INTO owner_settings (id, owner_telegram_id, timezone, created_at) VALUES (1, 123456789, 'Europe/Kyiv', ?)`
  ).run(Date.now());
});

afterAll(() => {
  db.close();
  try { unlinkSync(dbPath); } catch {}
});

function makeSnapshot(id: number): SourceSnapshot {
  return {
    id,
    chatId: 100,
    messageId: 200 + id,
    chatUsername: null,
    senderName: null,
    senderUsername: null,
    messageText: `durability test ${id}`,
    mediaFileId: null,
    mediaType: null,
    isMediaProtected: false,
    createdAt: Date.now(),
  };
}

describe("Durability: restart simulation", () => {
  it("firing-state reminder is re-fired after simulated crash (ADR-0005 at-least-once)", async () => {
    const snapshotData = {
      chatId: 100,
      messageId: 300,
      chatUsername: null,
      senderName: null,
      senderUsername: null,
      messageText: "crash test",
      mediaFileId: null,
      mediaType: null,
      isMediaProtected: false,
      createdAt: Date.now(),
    };
    const r = Reminder.create({ snapshot: { ...snapshotData, id: 0 } });
    const saved = await repo.saveWithSnapshot(snapshotData, r);

    // Simulates crash mid-fire: state stuck at 'firing', delivery not confirmed
    db.prepare("UPDATE reminders SET state='firing', scheduled_at=? WHERE id=?")
      .run(Date.now() - 1000, saved.id);

    const gateway = makeFakeGateway();
    const fireUC = new FireDueReminders(repo, gateway, OWNER_CHAT_ID);

    await fireUC.execute();

    const updated = await repo.findById(saved.id!);
    expect(updated!.state).toBe("fired");
    expect(updated!.deliveredAt).not.toBeNull();
    expect(gateway.sendReminder).toHaveBeenCalledOnce();
  });

  it("a just-delivered 'fired' reminder is not re-sent before its next repeat slot (ADR-0005)", async () => {
    const snapshotData = {
      chatId: 101,
      messageId: 301,
      chatUsername: null,
      senderName: null,
      senderUsername: null,
      messageText: "already fired",
      mediaFileId: null,
      mediaType: null,
      isMediaProtected: false,
      createdAt: Date.now(),
    };
    const r = Reminder.create({ snapshot: { ...snapshotData, id: 0 } });
    const saved = await repo.saveWithSnapshot(snapshotData, r);

    db.prepare(
      "UPDATE reminders SET state='fired', scheduled_at=?, delivered_at=?, fired_message_id=99 WHERE id=?"
    ).run(Date.now() - 1000, Date.now() - 500, saved.id);

    const gateway = makeFakeGateway();
    const fireUC = new FireDueReminders(repo, gateway, OWNER_CHAT_ID);

    await fireUC.execute();

    expect(gateway.sendReminder).not.toHaveBeenCalled();

    // The same row, left unanswered for over a day, is repeated and its old message removed.
    db.prepare("UPDATE reminders SET delivered_at=?, fired_message_id=98 WHERE id=?")
      .run(Date.now() - 25 * 60 * 60 * 1000, saved.id);

    await fireUC.execute();

    expect(gateway.sendReminder).toHaveBeenCalledOnce();
    expect(gateway.deleteMessage).toHaveBeenCalledWith(OWNER_CHAT_ID, 98);
    const repeated = await repo.findById(saved.id!);
    expect(repeated!.state).toBe("fired");
    expect(repeated!.firedMessageId).toBe(99);
  });

  it("firing-state reminder with delivered_at set is re-sent (at-least-once: crash after Telegram ack, before state update)", async () => {
    // This demonstrates the real at-least-once edge case: if the service crashed
    // after Telegram confirmed delivery but before repo.update(fired) committed,
    // the reminder stays 'firing' and IS re-fired on next startup.
    // This is the accepted trade-off (§6.1) — no silent loss, possible duplicate.
    const snapshotData = {
      chatId: 102,
      messageId: 302,
      chatUsername: null,
      senderName: null,
      senderUsername: null,
      messageText: "at-least-once crash",
      mediaFileId: null,
      mediaType: null,
      isMediaProtected: false,
      createdAt: Date.now(),
    };
    const r = Reminder.create({ snapshot: { ...snapshotData, id: 0 } });
    const saved = await repo.saveWithSnapshot(snapshotData, r);

    // Simulate: firing + delivered_at already set (Telegram ack received before crash)
    db.prepare(
      "UPDATE reminders SET state='firing', scheduled_at=?, delivered_at=? WHERE id=?"
    ).run(Date.now() - 1000, Date.now() - 500, saved.id);

    const gateway = makeFakeGateway();
    const fireUC = new FireDueReminders(repo, gateway, OWNER_CHAT_ID);

    await fireUC.execute();

    // Re-sends because 'firing' state is picked up by findFiring (no delivered_at guard)
    expect(gateway.sendReminder).toHaveBeenCalledOnce();
    const updated = await repo.findById(saved.id!);
    expect(updated!.state).toBe("fired");
  });

  it("does not repeat a reminder the Owner deleted while an earlier repeat was being sent", async () => {
    const dayAgo = Date.now() - 25 * 60 * 60 * 1000;
    const ids: number[] = [];
    for (const messageId of [303, 304]) {
      const { id: _id, ...snapshotData } = makeSnapshot(messageId);
      const saved = await repo.saveWithSnapshot(
        snapshotData,
        Reminder.create({ snapshot: { ...snapshotData, id: 0 } })
      );
      db.prepare("UPDATE reminders SET state='fired', delivered_at=?, fired_message_id=? WHERE id=?")
        .run(dayAgo, messageId, saved.id);
      ids.push(saved.id!);
    }

    const gateway = makeFakeGateway();
    vi.mocked(gateway.sendReminder).mockImplementationOnce(async () => {
      await new ResolveReminder(repo).execute({ reminderId: ids[1]!, action: "delete" });
      return { messageId: 99 };
    });

    await new FireDueReminders(repo, gateway, OWNER_CHAT_ID).execute();

    expect(gateway.sendReminder).toHaveBeenCalledOnce();
    expect((await repo.findById(ids[1]!))!.state).toBe("deleted");
  });
});
