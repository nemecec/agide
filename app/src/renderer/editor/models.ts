/**
 * The model registry (0047 section 5.2): one model per URI with a reference count, disposed when its last holder releases it,
 * at most `editor.maxModels` alive, the least recently used model without a holder going first. w-monaco builds it on the
 * URIs of `modelUris.ts`.
 */
export interface ModelHolder {
  readonly uri: string;
  release(): void;
}
