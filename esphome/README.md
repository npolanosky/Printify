# P-touch bridge

ESP32-S3 firmware that puts a USB Brother P-touch printer (built for the PT-P700)
on Wi-Fi. Printify sends it jobs over TCP port 9100, and Home Assistant sees the
printer's state through the ESPHome integration.

## Setup

1. Copy `secrets.example.yaml` to `secrets.yaml` and fill it in.
2. `esphome run ptouch-bridge.yaml`
3. Reserve the board's IP address in your router, then point Printify at it:
   `brotherDevice: "tcp://<bridge-ip>:9100"`. Prefer the IP over
   `ptouch-bridge.local`; `.local` names are unreliable, especially in containers.

The board needs a USB host connection to the printer (on many boards, the USB-OTG
jumper), and the printer's Editor Lite mode must be off.

## Status light

| Light | Meaning |
|---|---|
| Dim green | Ready |
| Breathing light blue | Printing |
| Breathing orange | Print head cooling down; printing resumes by itself |
| Blinking red | Printer problem: no tape, cover open, cutter jam, Editor Lite on |
| Blinking purple | No printer found on USB: off, unplugged, or OTG jumper missing |
| Steady purple | Printer connected but not answering |
| Blinking blue | No Wi-Fi |

The "Status light" switch in Home Assistant turns it off.

## Printing from Home Assistant

```yaml
rest_command:
  print_label:
    url: "http://<printify-ip>:8020/labelmake"
    method: post
    content_type: "application/json"
    payload: '{{ {"text": text, "copies": copies | default(1)} | to_json }}'
    timeout: 60
```

```yaml
action: rest_command.print_label
data:
  text: "Leftovers\n{{ now().strftime('%b %-d') }}"
```

Up to 5 lines. Optional JSON fields: `tapeSize` (defaults to the loaded tape),
`printerId` (needed with several Brother tape printers), `copies`, and
`labelMode` (`cut`, `chain` or `strip`).
