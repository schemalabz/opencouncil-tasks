import { GenerateVoiceprintRequest, GenerateVoiceprintResult } from "../types.js";
import { defineTask, untracked } from "./defineTask.js";
import PyannoteDiarizer from "../lib/PyannoteDiarize.js";
import { splitAndUploadMedia } from "./utils/mediaOperations.js";

export const generateVoiceprint = defineTask({
    extract: { label: 'Extract audio' },
    voiceprint: { label: 'Generate voiceprint' },
}, async (request: GenerateVoiceprintRequest, step): Promise<GenerateVoiceprintResult> => {
    const { mediaUrl, personId, segmentId, startTimestamp, endTimestamp, cityId } = request;

    // First extract the audio segment
    // Use the shared utility function to extract and upload the audio
    const audioResult = await step('extract', () => splitAndUploadMedia(
        mediaUrl,
        "audio",
        [
            {
                startTimestamp,
                endTimestamp,
            },
        ],
        `voiceprints/${cityId}/${personId}`,
        untracked,
    ));

    const audioUrl = audioResult.url;
    const audioDuration = audioResult.duration;

    // Now generate the voiceprint embedding using the audio
    const diarizer = PyannoteDiarizer.getInstance();
    const voiceprint = await step('voiceprint', () => diarizer.generateVoiceprint(audioUrl));

    return {
        audioUrl,
        voiceprint,
        duration: audioDuration,
    };
});
