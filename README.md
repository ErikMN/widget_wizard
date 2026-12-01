# Widget Wizard <img src="files/images/wiz_hat.png" width="50" alt="Widget Wizard logo"/>

<div align="center">
  <table border="2" cellpadding="10" cellspacing="0" width="100%">
    <tr>
      <td align="center">
        <strong>⚠️ UNOFFICIAL APP ⚠️</strong><br/>
        Requires "Allow unsigned apps" to be enabled on the device.
      </td>
    </tr>
  </table>
</div>

## What is this?

Web frontend for managing in-stream widgets and overlays on Axis network cameras. \
Written in TypeScript and React.

Also useful for rapid prototyping of modern UI against a target device for feature development.

The UI runs directly on the camera as part of the installed ACAP application (see below).

The ACAP application also provides an optional WebSocket server backend to stream real-time
system metrics to the frontend. \
The backend application needs to be running for this feature to be working.

### Features

* Create and edit in-stream widgets and overlays
* Switch between the legacy widget API and the v3 API on supported devices
* Auto-generated UI controls for different types of widgets
* Fine-tune widgets and overlays with the built-in JSON editor
* Customizable bounding boxes for easy repositioning of widgets and overlays
* Backup and restore widgets and overlays to browser local storage
* Draw and edit polygon privacy masks directly on the video
* Built-in video-player with support for (almost) all resolutions and formats offered by the device
* Live PTZ controls
* Optional WebSocket backend for real-time system metrics
* Responsive and easy to use
* Great for rapid prototyping of modern UI solutions
* ACAP setup scaffolding included 🔋

### Privacy masks

Mask copies receive unique names within the 64-character limit. Shape, name and
enable/disable changes are saved in order for each mask. Responses from a previous
channel cannot replace the selected channel's mask list.

View areas without their own privacy-mask settings show an unsupported message
and make no mask requests. Configure their masks from the main camera view.

#### PTZ cameras

Mask outlines, labels and editing handles hide immediately when Widget Wizard's
keyboard or crosshair controls start moving or zooming the camera. After the
stop command succeeds, the app makes a short, bounded check of
`ptz.cgi?query=position`, then reads `privacymask.cgi?query=listpxjson` before
showing the editor again. No position requests are made while idle or while
the controls are moving the camera. Checks are cancelled when the tab is hidden
or the page is closed. The camera's actual privacy masks remain visible.

Moves made from the camera's official UI or another client are not tracked.
Reopen the privacy masks page to load mask positions after an external move.
Controls use the selected channel's movement capabilities, so a fixed camera
does not receive unsupported PTZ commands or hide its mask editor.

## Get the latest pre-built release under [Releases](https://github.com/ErikMN/widget_wizard/releases)

## How to build 🛠️

Make sure you have [Docker](https://www.docker.com/) and Make installed.

Then run:

```shell
make app
```

This produces an installable ACAP `.eap` file for installation on the device.

## Screenshot

<img src="files/images/latest_screenshot.jpg" width="800" alt="Widget Wizard screenshot"/>

## Purpose

Hobby project to learn about modern UI development against a moving target. \
Axis cameras are advanced devices with a lot of features and a built-in
configuration web UI. \
**Recreating the full official UI is outside the scope of this project.**

This frontend is deployed by using the [ACAP](https://www.axis.com/products/acap)
framework which allows for installing custom applications on an Axis device.

Standalone web deployment isn’t possible because the device does not expose the
[CORS](https://en.wikipedia.org/wiki/Cross-origin_resource_sharing)
headers required for browser access.

The system-monitor is an embedded C WebSocket server bundled with the ACAP application. \
Starting the ACAP application on the device will start the WebSocket server for realtime system analytics.
