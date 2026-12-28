import type { Request } from "express";

export type Language = "en" | "id";

/** The language of the page that sent this. Indonesian when it does not say. */
export const languageOf = ({ body }: Pick<Request, "body">): Language =>
  String(body.language).startsWith("en") ? "en" : "id";
