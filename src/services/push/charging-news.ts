import type { Language } from "../../utils/language";
import { tell, type News } from "./push";

// An hour later somebody has seen for themselves.
const TTL_SECONDS = 60 * 60;

const nameIn = (ticket: unknown) =>
  (ticket as { stationInfo?: { name?: string } } | null)?.stationInfo?.name ?? "";

/**
 * Passes on what matters while somebody is away from their car, also when the page is
 * closed. The words and tags are those of the page, so that where both are shown the one
 * takes the place of the other. See notify in stationDetail.json.
 */
export const tellAboutCharging = (user: string, station: string, payload: unknown): void => {
  const event = payload as {
    type?: string;
    notifyAtPercent?: number;
    ticket?: unknown;
    completedTicket?: unknown;
  };
  const url = `/station/${station}`;
  let news: ((language: Language) => News) | undefined;

  if (event.type === "completed") {
    const name = nameIn(event.completedTicket);
    const tag = `charge-complete-${station}`;
    news = (language) =>
      language === "en"
        ? { title: "Charging complete", body: `Your car finished charging at ${name}.`, tag, url }
        : { title: "Pengisian selesai", body: `Mobil Anda selesai mengisi daya di ${name}.`, tag, url };
  } else if (event.type === "target-reached") {
    const name = nameIn(event.ticket);
    const percent = event.notifyAtPercent;
    const tag = `charge-target-${station}`;
    news = (language) =>
      language === "en"
        ? { title: `Battery at ${percent}%`, body: `Your car's battery reached ${percent}% at ${name}.`, tag, url }
        : { title: `Baterai di ${percent}%`, body: `Baterai mobil Anda mencapai ${percent}% di ${name}.`, tag, url };
  }
  if (news) void tell(user, news, TTL_SECONDS);
};
