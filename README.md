# Apex Launcher

**Apex Launcher** (`apex-launcher.exe` + `apex-core.exe`) is a standalone Windows x64 compatibility launcher and configurator designed with a clean, minimalist dark interface and zero clutter.

**This repository and its release archives contain no game files, game assets, saves, caches, or proprietary SDK binaries.** Supply your own copy of `game_scarlett_master.exe` and use the built-in **Runtimes** tab to download verified external runtimes.

## Features

- **Organized Multi-Tab Interface (Zero Emojis):**
  - **Inicio:** Folder/executable selection, hardware detection, runtime summary, and 1-click Play / Prepare Shaders.
  - **Video e Tela:** Resolution (including sub-720p `1024x576` and `960x540`), Window Mode, V-Sync (`sync_interval` + DXGI Swapchain V-Sync / Allow Tearing), HDR10, FPS caps, DLSS / DLAA (Native) / FSR / XeSS / Game Upscaler, TAA, Map MSAA, Sharpening (RCAS/CAS), DLSS Ray Reconstruction, Frame Generation (2x/3x/4x), NVIDIA Reflex & Frame Warp.
  - **Graficos e Mundo:** Complete engine graphics settings grouped into Textures & Materials, Water & Fluids, Terrain/Foliage & Draw Distances, Shadows/Lighting/Ray Tracing, Post-Processing/Effects, Population/Traffic, and Advanced options.
  - **Desempenho:** One-click VRAM presets (`4 GB VRAM`, `Balanced`, `Quality`, `Reset`), Stream Budget, Card Budget, Kept Mips Cache, Subrender Workers, and hardware queue toggles.
  - **Controles:** Full interactive keyboard/mouse remapping (`bindings.ini`) using Modern PC MiniXS-style defaults and sub-10 FPS low-latency mouse look (`STALE_US = 1_000_000`).
  - **Runtimes:** Integrated SHA-256-verified downloader and local importer for Direct3D 12 Agility SDK, SDL3, NVIDIA DLSS, Streamline, AMD FSR, and Intel XeSS.
  - **Console:** Real-time runtime and shader log streaming with filters.

## License & Attributions

Licensed under GNU General Public License v3.0 or later ([LICENSE](LICENSE)). See [NOTICE](NOTICE) for upstream open-source attributions (`skuza-oss/vodka` and `Androtim/MiniXS`).
