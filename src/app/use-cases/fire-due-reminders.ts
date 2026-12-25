import type { ReminderRepository } from "../ports/reminder-repository.js";
import { TelegramDeleteWindowError, type TelegramGateway } from "../ports/telegram-gateway.js";
import type { Reminder } from "../../domain/reminder.js";
import { nextRepeatAt } from "../../domain/repeat-schedule.js";

export class FireDueReminders {
  constructor(
    private readonly repo: ReminderRepository,
    private readonly gateway: TelegramGateway,
    private readonly ownerChatId: number
  ) {}

  async execute(): Promise<void> {
    const now = Date.now();
    const due = await this.repo.findDuePending(now);
    const stuck = await this.repo.findFiring();
    const unanswered = await this.findDueRepeats(now);

    const toFire = [...due, ...stuck, ...unanswered];

    for (const queued of toFire) {
      // Sending takes time: the Owner may have deleted or snoozed this one since
      // it was queued, and saving the stale copy would undo that.
      const reminder = await this.repo.findById(queued.id!);
      if (!reminder || reminder.state !== queued.state) continue;

      if (reminder.state === "pending") {
        reminder.startFiring();
        await this.repo.update(reminder);
      } else if (reminder.state === "fired") {
        reminder.startRepeat();
        await this.repo.update(reminder);
      }

      // Set only for a repeat: a snoozed reminder has already dropped it.
      const previousMessageId = reminder.firedMessageId;

      try {
        const result = await this.gateway.sendReminder(this.ownerChatId, reminder);
        reminder.markFired(result.messageId);
        await this.repo.update(reminder);
      } catch {
        // leave in firing state for re-fire on next tick (ADR-0005)
        continue;
      }

      if (previousMessageId !== null) await this.removePreviousMessage(previousMessageId);
    }
  }

  private async findDueRepeats(nowMs: number): Promise<Reminder[]> {
    const fired = await this.repo.findFired();
    if (fired.length === 0) return [];

    const settings = await this.repo.getOwnerSettings();
    const timezone = settings?.timezone ?? "UTC";
    return fired.filter(
      (r) => r.deliveredAt !== null && nextRepeatAt(r.deliveredAt, timezone) <= nowMs
    );
  }

  // Best-effort: the repeat is already delivered, so a leftover message must
  // not stop the remaining reminders from firing.
  private async removePreviousMessage(messageId: number): Promise<void> {
    try {
      await this.gateway.deleteMessage(this.ownerChatId, messageId).catch(async (err) => {
        if (!(err instanceof TelegramDeleteWindowError)) throw err;
        await this.gateway.editMessageToPlaceholder(
          this.ownerChatId,
          messageId,
          "🔁 Нагадування надіслано повторно"
        );
      });
    } catch (err) {
      console.warn({ module: "fire", event: "previous_message_cleanup_failed", error: String(err) });
    }
  }
}
