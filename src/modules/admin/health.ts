import { sql } from "drizzle-orm";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { db } from "../../db";
import {
  getActiveRadioModel,
  getRadioModelDir,
  getRadioTuning,
} from "../../utils/radio";
import { Storage } from "../../utils/storage";
import { RadioService } from "../radio/service";

export async function getAdminHealth() {
  const bridge =
    process.env.YTDLP_SERVICE_URL?.trim().replace(/\/+$/, "") ||
    "http://localhost:8080";
  const [database, downloader, storage, radio] = await Promise.all([
    db.execute(sql`select 1`).then(
      () => true,
      () => false,
    ),
    fetch(`${bridge}/health`, { signal: AbortSignal.timeout(2500) })
      .then(async (response) => {
        await response.body?.cancel();
        return response.ok;
      })
      .catch(() => false),
    Storage.checkHealth(AbortSignal.timeout(2500)),
    existsSync(join(getRadioModelDir(), getActiveRadioModel().file))
      ? RadioService.getStatus().then(
          (status) => ({ ...status, autoIndex: getRadioTuning().autoIndex }),
          () => null,
        )
      : null,
  ]);
  return { database, downloader, storage, radio };
}
