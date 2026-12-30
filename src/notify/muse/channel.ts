// Muse への通知。登録情報の保存と、送る順番の管理をする。
import type { z } from "zod";
import type { Assignment } from "../../workspace/questions";
import type { Channel, Outcome } from "../channel";
import { Unpaired, findVm, notifyMuse, type Device, type Pairing, type Store } from "./push";

const MUSE = "muse";

export class MuseGadget implements Channel {
  private turn: Promise<unknown> = Promise.resolve();
  private store: Store;

  constructor(private kv: SyncKvStorage) {
    this.store = {
      get: () => kv.get<Device>(MUSE),
      save: (from, to) => {
        if (this.store.get()?.nodeId === from.nodeId) kv.put(MUSE, to);
      },
    };
  }

  get paired(): boolean {
    return this.store.get() !== undefined;
  }

  targets(agent: string): string[] {
    return agent === MUSE && this.paired ? [MUSE] : [];
  }

  owns(target: string): boolean {
    return target === MUSE;
  }

  /** 同時にトークンを更新すると登録が無効になりうるので、1件ずつ送る。 */
  send(_target: string, q: Assignment): Promise<Outcome> {
    const turn = this.turn.then(() => this.sendNow(q.id));
    this.turn = turn.catch(() => {});
    return turn;
  }

  private async sendNow(question: number): Promise<Outcome> {
    const paired = this.store.get()?.nodeId;
    const result = await notifyMuse(this.store, question);
    console.log(`question ${question}: muse ${result}`);
    if (result === "unpaired" && paired && this.store.get()?.nodeId === paired) {
      console.error("muse: 登録が無効です。scripts/muse/pair.ps1 で登録し直してください");
      this.kv.delete(MUSE);
    }
    if (result === "not_sent") return "retry";
    return result === "sent" || result === "unknown" ? result : "failed";
  }

  /** 登録を保存する。Muse が受け付けなければ、前の登録に戻してその理由を返す。 */
  async pair(pairing: z.infer<typeof Pairing>): Promise<string | null> {
    const before = this.store.get();
    const device: Device = { ...pairing, chatId: before?.chatId ?? crypto.randomUUID() };
    this.kv.put(MUSE, device);
    try {
      await findVm(this.store, device);
      return null;
    } catch (e) {
      // 通信の失敗なら登録は残す（トークンはもう更新されているかもしれず、次の通知でまた試せる）
      if (e instanceof Unpaired) {
        if (before) this.kv.put(MUSE, before);
        else this.kv.delete(MUSE);
      }
      return (e as Error).message;
    }
  }
}
