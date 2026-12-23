/// <reference types="vite/client" />

/** Compile-time flags so production builds dead-code eliminate all sample fixtures. */
declare const __VEYRA_DEMO_MODE__: boolean;
declare const __VEYRA_DATA_MODE__: "sample" | "live" | "unconfigured";

interface ImportMetaEnv {
  readonly VITE_DEMO_MODE?: string;
  readonly VITE_API_MODE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
