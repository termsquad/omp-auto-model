import type { Model } from "@oh-my-pi/pi-ai";

export const AUTO_PROVIDER = "omp-auto-model";
export const AUTO_API_PREFIX = "omp-auto-model-stream-";
export const AUTO_MODEL_ID = "auto";

export function isAuto(model: Model | undefined): boolean {
  return model?.provider === AUTO_PROVIDER && model.id === AUTO_MODEL_ID && model.api.startsWith(AUTO_API_PREFIX);
}
