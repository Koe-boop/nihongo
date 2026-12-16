import type { Request, Response } from "express";

export function publicLivenessHandler(_req: Request, res: Response): void {
  res.status(200).json({ ok: true });
}
