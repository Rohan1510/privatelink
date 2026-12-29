import process from "node:process";
import { createTurnHandler } from "../server/turnCredentials.js";

export default createTurnHandler(process.env);
