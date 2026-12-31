import dotenv from 'dotenv';
import PyannoteDiarizer from "../lib/PyannoteDiarize.js";
import { DiarizeRequest, DiarizeResult } from "../types.js";

dotenv.config();

export const diarize = async ({ audioUrl, voiceprints }: Omit<DiarizeRequest, "callbackUrl">): Promise<DiarizeResult> => {
    const diarizer = PyannoteDiarizer.getInstance();
    return diarizer.diarize([{ url: audioUrl, start: 0 }], voiceprints);
};