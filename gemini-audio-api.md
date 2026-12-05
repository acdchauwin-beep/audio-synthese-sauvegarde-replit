---
name: Gemini audio API behavior
description: API-version and smoke-test lessons for Gemini audio uploads.
---

For Gemini audio analysis, make the API version explicit. The default `v1` endpoint rejected audio input with Interactions, while `v1beta` supports audio inputs. In this app, `models.generateContent` with a Files API URI in `fileData` completed successfully.

**Why:** A healthy server and a valid key did not reveal that the original audio request shape was incompatible with the default API version; a short synthetic audio request exposed the real behavior without using a user's recording.

**How to apply:** When adding or changing Gemini audio processing, verify a short synthetic file through upload, inference, and structured-output parsing. Do not treat a health check or key validation as an end-to-end audio test.
