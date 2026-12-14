# synapsNEURO

Procedural audio synthesis and neuronal network simulation engine under `synapsLABS`.

## Overview

`synapsNEURO` combines audio DSP engines in `web/engines/` (including `mycelium.js`, `aether.js`, `biorhythm.js`, and 45+ additional engines), web UI templates in `web/templates/`, hardware/CV scripts in `pi_scripts/`, and service orchestration (`service.py`, `brain_state_ext.py`).

## Runtime & Services

- Managed via `systemd` (`synaps-neuro.service`).
- Works alongside `synaps-brain.service` (`/opt/synapsBrain`) for telemetry and neural state exchange.
