# Faceclaw - An unofficial user interface for the Even Realities G2 smart glasses

This is an unofficial user interface for the Even Realities G2 smart glasses.
It is entirely unofficial, and comes with no support or warranty from Even
Realities or from anyone.

This app runs on Android, and requires installing custom firmware on the
glasses. The Android app itself can install and uninstall the custom firmware;
it downloads the stock firmware from Even and applies patches generated from
https://github.com/jimrandomh/g2flash.

User-facing documentation lives at https://faceclaw.org/.


## Screenshots

![App launcher](website/screenshots/launcher.png)
![Music player](website/screenshots/music-player.png)
![Customization settings](website/screenshots/settings-customization.png)
![Assistant settings](website/screenshots/settings-assistant.png)
![Compass](website/screenshots/compass.png)
![Blocks](website/screenshots/blocks.png)

## Installation

Download faceclaw-<version>.apk from the GitHub releases section on the phone
that will be paired with the glasses and install it. On first run, the app will
walk you through pairing with the glasses and installing custom firmware.


## Compiling

For the NativeScript iOS port, see [iOS development](notes/ios-development.md).
Use `scripts/pull_config_ios.sh` and `scripts/push_config_ios.sh` to transfer iPhone
settings; see [iOS config transfer](scripts/ios-config.md) for options and Android XML support.
The instructions below build the Android app.

If you want to customize faceclaw, the best way to do it is to download the
source code and using a coding agent such as Codex or Claude Code.

To compile, you will need an Android SDK environment with SDK version 35
installed and licenses accepted, and the ANDROID_HOME pointing to the install.
You will need Nativescript installed, and a JDK environment (v21), with the
JAVA_HOME environment variable pointed at it. You will also need a reasonably
up to date npm and nodejs installed. Y