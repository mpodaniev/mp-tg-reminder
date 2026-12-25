import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { FireDueReminders } from "../fire-due-reminders.js";
import { InMemoryReminderRepository } from "./helpers/in-memory-repo.js";
import { Reminder } from "../../../domain/reminder.js";
import type { SourceSnapshot } from "../../../domain/value-objects/source-snapshot.js";
import { TelegramDeleteWindowError, type TelegramGateway } from "../../ports/telegram-gateway.js";

const OWNER_ID = 123456789;
const OWNER_CHAT_ID = 777;

function makeSnapshot(id = 1): SourceSnapshot {
  return {
    id,
    chatId: 100,
    messageId: 200,
    chatUsername: "chat",
    senderName: null,
    senderUsername: null,
    messageText: "Fire me",
    mediaFileId: null,
    mediaType: null,
    isMediaProtected: false,
    createdAt: Date.now() - 10_000,
  };
}

function makeFakeGateway(): TelegramGateway {
  return {
    sendReminder: vi.fn().mockResolvedValue({ messageId: 42 }),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    editMessageToPlaceholder: vi.fn().mockResolvedValue(undefined),
    editListMessage: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue(undefined),
  };
}

function seedDueReminder(repo: InMemoryReminderRepository, id = 1): Reminder {
  const r = Reminder.reconstitute({
    id,
    snapshot: makeSnapshot(id),
    state: "pending",
    scheduledAt: Date.now() - 1000,
  });
  repo.reminders.set(id, r);
  return r;
}

describe("FireDueReminders use case", () => {
  let repo: InMemoryReminderRepository;
  let gateway: TelegramGateway;
  let useCase: FireDueReminders;

  beforeEach(() => {
    repo = new InMemoryReminderRepository(OWNER_ID, "Europe/Kyiv");
    gateway = makeFakeGateway();
    useCase = new FireDueReminders(repo, gateway, OWNER_CHAT_ID);
  });

  it("marks reminder as firing before sending (AC-04)", async () => {
    seedDueReminder(repo);
    let stateAtSend = "";
    (gateway.sendReminder as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      stateAtSend = repo.reminders.get(1)!.state;
      return { messageId: 42 };
    });

    await useCase.execute();
    expect(stateAtSend).toBe("firing");
  });

  it("marks reminder as fired and sets delivered_at after gateway ack (AC-04)", async () => {
    seedDueReminder(repo);
    await useCase.execute();

    const r = repo.reminders.get(1)!;
    expect(r.state).toBe("fired");
    expect(r.deliveredAt).not.toBeNull();
    expect(r.firedMessageId).toBe(42);
  });

  it("re-fires a reminder stuck in firing state (crash simulation, ADR-0005)", async () => {
    const r = Reminder.reconstitute({
      id: 1,
      snapshot: makeSnapshot(),
      state: "firing",
      scheduledAt: Date.now() - 1000,
    });
    repo.reminders.set(1, r);

    await useCase.execute();

    const updated = repo.reminders.get(1)!;
    expect(updated.state).toBe("fired");
  });

  it("does not re-fire already-delivered reminders (delivered_at guard)", async () => {
    const r = Reminder.reconstitute({
      id: 1,
      snapshot: makeSnapshot(),
      state: "fired",
      scheduledAt: Date.now() - 1000,
      deliveredAt: Date.now() - 500,
      firedMessageId: 99,
    });
    repo.reminders.set(1, r);

    await useCase.execute();

    expect(gateway.sendReminder).not.toHaveBeenCalled();
  });

  it("calling execute() twice for the same due reminder (retried wake call) sends exactly once (AC-06)", async () => {
    seedDueReminder(repo);

    await useCase.execute();
    await useCase.execute();

    expect(gateway.sendReminder).toHaveBeenCalledTimes(1);
    expect(repo.reminders.get(1)!.state).toBe("fired");
  });

  it("a reminder left in firing after a failed send is retried but never sent successfully twice (AC-06)", async () => {
    seedDueReminder(repo);
    (gateway.sendReminder as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error("network blip"))
      .mockResolvedValue({ messageId: 42 });

    await useCase.execute(); // fails, left in "firing"
    expect(repo.reminders.get(1)!.state).toBe("firing");

    await useCase.execute(); // retries, succeeds
    expect(repo.reminders.get(1)!.state).toBe("fired");

    await useCase.execute(); // a later tick must not re-send the already-fired reminder

    expect(gateway.sendReminder).toHaveBeenCalledTimes(2);
  });
});

describe("FireDueReminders — repeating unanswered reminders", () => {
  const FIRST_DELIVERY = Date.parse("2026-12-24T15:00:00+02:00");
  const EVENING = Date.parse("2026-12-24T19:00:00+02:00");
  const NEXT_MORNING = Date.parse("2026-12-25T07:00:00+02:00");

  let repo: InMemoryReminderRepository;
  let gateway: TelegramGateway;
  let useCase: FireDueReminders;
  let sendReminder: ReturnType<typeof vi.fn>;

  function seedFired(id = 1, firedMessageId = 41): void {
    repo.reminders.set(
      id,
      Reminder.reconstitute({
        id,
        snapshot: makeSnapshot(id),
        state: "fired",
        scheduledAt: FIRST_DELIVERY,
        firedAt: FIRST_DELIVERY,
        deliveredAt: FIRST_DELIVERY,
        firedMessageId,
      })
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    repo = new InMemoryReminderRepository(OWNER_ID, "Europe/Kyiv");
    gateway = makeFakeGateway();
    sendReminder = gateway.sendReminder as ReturnType<typeof vi.fn>;
    useCase = new FireDueReminders(repo, gateway, OWNER_CHAT_ID);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays silent until the next slot, then sends again and removes the previous message", async () => {
    seedFired();

    vi.setSystemTime(EVENING - 1);
    await useCase.execute();
    expect(sendReminder).not.toHaveBeenCalled();

    vi.setSystemTime(EVENING);
    await useCase.execute();

    expect(sendReminder).toHaveBeenCalledTimes(1);
    expect(gateway.deleteMessage).toHaveBeenCalledExactlyOnceWith(OWNER_CHAT_ID, 41);
    const r = repo.reminders.get(1)!;
    expect(r.state).toBe("fired");
    expect(r.firedMessageId).toBe(42);
  });

  it("keeps alternating evening and morning while unanswered, once per slot", async () => {
    seedFired();

    for (const now of [EVENING, EVENING + 180_000, NEXT_MORNING, NEXT_MORNING + 180_000]) {
      vi.setSystemTime(now);
      await useCase.execute();
    }

    expect(sendReminder).toHaveBeenCalledTimes(2);
  });

  it("stops repeating once the Owner deletes the reminder", async () => {
    seedFired();
    repo.reminders.get(1)!.resolveDelete();

    vi.setSystemTime(NEXT_MORNING);
    await useCase.execute();

    expect(sendReminder).not.toHaveBeenCalled();
  });

  it("keeps firedAt at the first delivery, so reaction time in /stats spans all repeats", async () => {
    seedFired();
    vi.setSystemTime(EVENING);
    await useCase.execute();

    expect(repo.reminders.get(1)!.firedAt).toBe(FIRST_DELIVERY);
  });

  it("keeps the previous message when the repeat fails to send, and retries on the next tick", async () => {
    seedFired();
    sendReminder.mockRejectedValueOnce(new Error("network blip"));

    vi.setSystemTime(EVENING);
    await useCase.execute();
    expect(gateway.deleteMessage).not.toHaveBeenCalled();

    await useCase.execute();
    expect(repo.reminders.get(1)!.state).toBe("fired");
    expect(gateway.deleteMessage).toHaveBeenCalledExactlyOnceWith(OWNER_CHAT_ID, 41);
  });

  it("replaces the previous message with a placeholder when Telegram refuses to delete it", async () => {
    seedFired();
    (gateway.deleteMessage as ReturnType<typeof vi.fn>).mockRejectedValue(new TelegramDeleteWindowError());

    vi.setSystemTime(EVENING);
    await useCase.execute();

    expect(gateway.editMessageToPlaceholder).toHaveBeenCalledExactlyOnceWith(
      OWNER_CHAT_ID,
      41,
      "🔁 Нагадування надіслано повторно"
    );
  });

  it("a failed cleanup of one previous message does not block other reminders", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    seedFired(1, 41);
    seedFired(2, 51);
    (gateway.deleteMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("telegram down"));

    vi.setSystemTime(EVENING);
    await useCase.execute();

    expect(repo.reminders.get(1)!.state).toBe("fired");
    expect(repo.reminders.get(2)!.state).toBe("fired");
    expect(sendReminder).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("does not delete anything on the first delivery of a scheduled reminder", async () => {
    vi.setSystemTime(EVENING);
    seedDueReminder(repo);
    await useCase.execute();

    expect(gateway.deleteMessage).not.toHaveBeenCalled();
  });
});
