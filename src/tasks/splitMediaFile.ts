import { createMuxAsset } from "../lib/mux.js";
import { SplitMediaFileRequest, SplitMediaFileResult } from "../types.js";
import { defineTask, untracked } from "./defineTask.js";
import { splitAndUploadMedia } from "./utils/mediaOperations.js";

export const splitMediaFile = defineTask({
  cut: { label: 'Cut parts', unit: 'parts' },
}, (request: SplitMediaFileRequest, step): Promise<SplitMediaFileResult> => step('cut', async count => {
  const { url, type, parts } = request;

  const results: SplitMediaFileResult["parts"] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    count(i, parts.length);

    const result = await splitAndUploadMedia(
      url,
      type,
      part.segments,
      `${type}-parts`,
      untracked
    );

    const partResult: SplitMediaFileResult["parts"][0] = {
      id: part.id,
      url: result.url,
      type,
      duration: result.duration,
      startTimestamp: result.startTimestamp,
      endTimestamp: result.endTimestamp,
    };

    // Only generate muxPlaybackId for video parts
    if (type === "video") {
      const muxResult = await createMuxAsset(result.url);
      partResult.muxPlaybackId = muxResult.playbackId;
      partResult.muxAssetId = muxResult.assetId;
    }

    results.push(partResult);
  }

  return { parts: results };
}));
