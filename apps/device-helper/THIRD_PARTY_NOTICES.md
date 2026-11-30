# Third party notices

`aftermath-device-helper` talks to Xcode's private CoreSimulator and SimulatorKit frameworks. The
facts it relies on, and the code ported from the projects below, keep their notices here. All four
projects are MIT licensed. Each one's LICENSE file was read (idb and OpenSimulator before anything
was ported, 2026-11-30; OpenDeviceHub and Siniulator through `gh api repos/<repo>/license` in fix
round 1), and the copyright lines below are copied from those files verbatim.

## facebook/idb (FBSimulatorControl)

Copyright (c) Meta Platforms, Inc. and affiliates. MIT license. https://github.com/facebook/idb

Ported into `Sources/DeviceHelper/HID.swift` from `FBSimulatorControl/HID/SimulatorIndigoHID.swift`
and `PrivateHeaders/SimulatorApp/Indigo.h`:

- the signatures of SimulatorKit's `IndigoHIDMessageForMouseNSEvent`,
  `IndigoHIDMessageForKeyboardArbitrary` and `IndigoHIDMessageForButton`, resolved with `dlsym`;
- the single-touch message: a contact sourced from the mouse builder (a unit size, so the point
  is already a ratio of the portrait screen), copied at offset `0x30` into a hand-built 320-byte
  message (`innerSize` `0x90` at `0x18`, event type `2` at `0x1c`, event kind `0xB` at `0x20`, a
  `mach_absolute_time` stamp at `0x24`), its payload duplicated at `0xb0` with the markers `1` and
  `2` at `0xc0` and `0xc4`; the x/y ratio offsets `0x3c` / `0x44`;
- the digitizer target `0x32`, the hardware-button target `0x33`, the directions down `1` and up
  `2`, and the button sources home `0`, lock `1` and Siri `0x400002`.

## nickolasdeluca/OpenSimulator

Copyright (c) 2026 Nickolas de Luca Alberton. MIT license.
https://github.com/nickolasdeluca/OpenSimulator

Ported from `Sources/SimBridge` and `Sources/SimulatorCore`:

- `Frameworks.swift`: the CoreSimulator candidates (`/Library/Developer/PrivateFrameworks`, then the
  developer directory) and SimulatorKit candidates (Xcode 27's `Contents/SharedFrameworks`, then the
  developer directory's `Library/PrivateFrameworks`), and the developer directory lookup
  (`DEVELOPER_DIR`, `xcode-select -p` unless it is the Command Line Tools, the default install);
- `Display.swift`: the CoreSimulator selectors and protocols (`SimServiceContext`, the device set,
  `SimDevice`, its IO ports and display descriptors), choosing the built-in panel whose size matches
  the device type's main screen, and the two frame callback styles (Xcode 27's
  `registerScreenCallbacksWithUUID:…` and the older damage-rectangle / IOSurface-change pair);
- `HID.swift`: creating `SimulatorKit.SimDeviceLegacyHIDClient` with `+alloc` / `-initWithDevice:error:`
  and sending through `-sendWithMessage:freeWhenDone:completionQueue:completion:`; the US keyboard
  table (`KeyboardMap`); the rotation message (`setOrientation`).

OpenSimulator's own notices credit the projects it learned these from, which this port therefore
also relies on:

- **OpenDeviceHub**, Copyright (c) 2026 Samuel Abada, MIT license,
  https://github.com/Mastersam07/OpenDeviceHub — the CoreSimulator selectors and protocols, the
  display port selection and the frame callback approach, verified on Xcode 26.5 and Xcode 27.
- **Siniulator**, Copyright (c) 2026 Siniulator contributors, MIT license,
  https://github.com/kmagiera/Siniulator
  — the `PurpleWorkspacePort` orientation message: the 112-byte buffer, the 108-byte message, the
  offsets `0`, `4`, `8`, `0x14`, `0x18`, `0x48` and `0x4c`, and the values `0x13`, `0x7b`,
  `50 | 0x20000` and `4`; the orientation values portrait `1`, upside down `2`, landscape right
  `3`, landscape left `4`.

---

The MIT license, as it applies to each of the works above:

> Permission is hereby granted, free of charge, to any person obtaining a copy of this software
> and associated documentation files (the "Software"), to deal in the Software without
> restriction, including without limitation the rights to use, copy, modify, merge, publish,
> distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
> Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or
> substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
> BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
> NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
> DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
