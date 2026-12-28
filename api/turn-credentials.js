import process from "node:process";
import { createTurnHandler } from "../server/turnCredentials.js";

export default function handler(req, res) {
  return createTurnHandler(process.env)(req, res);
}
