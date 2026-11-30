# Native video player

Widget Wizard displays video and positions widgets over the visible image.
All playback formats now use native player components.
The browser decodes the video and audio; JavaScript does not transcode media.

## Playback paths

| Format     | Transport           | Browser element |
| ---------- | ------------------- | --------------- |
| `MP4_H264` | HTTP MP4            | Video           |
| `MP4_AV1`  | HTTP MP4            | Video           |
| `RTP_H264` | RTSP over WebSocket | Video           |
| `RTP_JPEG` | RTSP over WebSocket | Canvas          |
| `MJPEG`    | HTTP MJPEG          | Image           |
| `JPEG`     | HTTP still image    | Image           |

The HTTP path consumes media already packaged by the device.
The RTSP path handles negotiation, depacketization and timing before
passing compressed images or fragmented MP4 to the browser.
The format identifiers and request types are defined in `types.ts`.
The five original identifiers remain compatible with saved settings;
`MP4_AV1` is new.

## Code map

| Component             | Responsibility                                                  |
| --------------------- | --------------------------------------------------------------- |
| `VideoPlayer`         | Authorization, fullscreen and overlay geometry                  |
| `CustomPlayer`        | Settings, playback intent and controls                          |
| `PlaybackArea.tsx`    | Select the transport adapter and forward its media element      |
| HTTP and RTP adapters | Own one playback request, its connection and cleanup            |
| `rtsp/`               | RTSP session control, RTP parsing and codec-specific processing |
| `mp4/`                | Fragment generation and bounded MediaSource buffering           |

Read the protocol details when changing those modules:

- [RTSP transport, JPEG playback and recording clocks](RTSP.md)
- [H.264 assembly and timing](H264.md)
- [MP4 generation and AAC synchronization](MP4.md)

## Playback scope

H.264 over RTSP requests audio by default, unless `audio=0` is supplied.
If no supported AAC track is advertised, continue with video only.
If live startup has valid timed video but cannot synchronize optional
audio before the startup limit or deadline, retry once without audio
in a fresh session. Recordings and initialized streams do not use
that fallback.
Audio volume controls are available only when RTSP AAC is selected.
HTTP MP4 remains muted.
Recording seeking requires a mapped RTSP H.264 timeline.

The RTSP implementation covers the Axis streaming subset documented in
the protocol notes, not every profile or extension of the standards.
Metadata streaming and a generic pipeline API are outside the current
player's scope. Initial audio and video alignment uses RTCP sender
reports; ongoing clock drift correction is not implemented.

## Format and resolution availability

AV1 is offered only when `root.Properties.Image.Format` lists `av1` and
MediaSource accepts the AV1 Main profile probe (`av01.0.08M.08`).
The probe is not a guarantee that every AV1 stream will decode.
The MP4 helper checks the actual response MIME type before playback.

An unavailable saved format falls back to the initial format, normally
H.264 MP4, without overwriting the preference.
A saved AV1 choice is restored when the device capabilities become available.

`streamResolutions.ts` reads the codec-specific resolution list for the
selected video channel, then the channel-wide and device-wide lists if
more specific information is missing. VAPIX camera numbers start at one;
parameter group indices start at zero. Special camera values use the
device-wide list.

The settings menu and playback request use the same effective resolution.
A saved resolution excluded by the reported list is omitted from the
request, allowing the device to select its default. The requested value
is retained and restored if it becomes supported again. When no list is
available, the requested resolution is kept.

See [VAPIX image parameters](https://developer.axis.com/vapix/network-video/parameter-management/image-api/)
and the [AV1 integration guide](https://developer.axis.com/video-streaming-and-recording/av1/how-to-guides/integration-guide-av1/).

## Playback lifecycle

A `PlaybackRequest` identifies the format, host, parameters, refresh
count, playback state and RTSP seek offset. Changing the request
invalidates previous playback properties.
`usePlaybackProperties.ts` ignores reports from inactive or terminated
requests and retains the last known aspect ratio while a stream starts.

HTTP MP4 and RTP H.264 explicitly request playback on `canplay`, rather
than rely on the browser's automatic playback buffering decision.
This follows the upstream video adapters. Playback starts muted;
audio preferences are applied after the first playback report.

Playback reports contain the media element and its intrinsic dimensions.
An optional initial volume enables the audio controls.
Save the user's volume and mute preferences independently of the active
request. Restore them when audio is available, including after refresh
or reload. Default to 100 percent volume and unmuted when no preference
has been saved. Muting preserves the slider position. Moving the slider
unmutes at the selected volume; unmuting from zero restores full volume.
If the browser refuses audible autoplay, resume muted without changing
either preference. The speaker button remains available and reflects
the muted state, including browser-imposed mute. Clicking it or changing
the slider attempts to enable audio during user interaction.
Stream statistics report zero volume while muted.
See [Chrome autoplay policy](https://developer.chrome.com/blog/autoplay)
and [HTMLMediaElement.play](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/play).
The optional timeline supplies recording range bounds and a reader for
current time, in seconds relative to the range start. Optional metrics are read from
the active stream when the statistics panel samples them. HTTP images
report dimensions and common startup metrics. HTTP MP4 reports an
open-ended media timeline. Neither supplies a placeholder volume.

Stopping or hiding the page closes the connection. An explicit Stop on a
live stream displays a faded JPEG snapshot with a no-video icon in the
upper-right corner. The centered Play button restarts playback using
the same action as the control bar. The stopped indicator blocks pointer
and wheel input to the covered overlay controls.
The snapshot uses the current camera and image settings, and is cleared
on restart or a change of stream settings. A failed snapshot request
leaves the black background. Recording playback and automatic suspension
do not request snapshots. Returning to the page restarts playback only
if the user has not pressed Stop.
The controls distinguish a requested stream from one that has reported
playback. Termination clears snapshots and statistics and shows the
no-video indicator. Stop and Refresh remain available.
Retryable failures may request reconnection when automatic retry is enabled.
Wait one second between attempts and allow three consecutive unsuccessful
reconnects. Successful playback or a manual request resets the budget.
Stopping or replacing a request cancels its pending retry.

`streamUrls.ts` constructs native VAPIX URLs and preserves supplied device
parameters, overriding the codec and container where required.
For RTSP, it supplies the media, WebSocket and session token URLs.

## HTTP images

`HttpImage.tsx` and `imageStream.ts` use the browser's JPEG decoder.
Each start uses a fresh cache-busting value.
Load events report intrinsic dimensions only when they change.
Stopping or an image error removes the source and listeners.
Errors invalidate playback without automatically retrying.

## HTTP MP4

`HttpMp4Video.tsx` owns the video element and reports its dimensions on
playback and resize. Both formats report the media element clock for
the live buffer meter and elapsed playback time. The meter shows the
contiguous playable time ahead in seconds on a fixed zero to ten second
scale. It shares the buffer measurement used by the statistics panel.
The scale matches the buffering threshold, not a latency target or a
hard capacity limit. Recording progress and seeking are separate.
HTTP MP4 does not support recording seeks.
H.264 and AV1 share `httpMp4Stream.ts`, which owns the
HTTP request and MediaSource. The browser parses and decodes the
fragmented MP4 data using the response MIME type.

Each buffer append or removal completes before another begins.
The helper retains about ten seconds of played media and pauses reading
when more than ten seconds are buffered ahead of the playhead, counting
media in all ranges without counting gaps.
Old data is removed in intervals of at least one second.
If an append exceeds the buffer quota, older played media is reclaimed
while retaining five seconds behind the playhead, and the append is
retried once. These limits are not a guarantee of fixed memory use.
The browser may extend removal to the next random access point.
HTTP playback does not inspect MP4 keyframe positions.
If removal makes the current position in a previously buffered range
unplayable, stop with a terminal error rather than retry the append
or wait for a stall. Long GOPs can still interrupt playback; safe
keyframe-aware removal is only available in the native RTP path.
See [MSE coded frame removal](https://www.w3.org/TR/media-source-2/#sourcebuffer-coded-frame-removal).

Stopping aborts the request and pending operations, detaches the source
and revokes the object URL. HTTP MP4 is treated as live playback: response
EOF releases the reader and stops playback before notifying the bounded
retry policy. Remaining buffered media is discarded rather than drained.
Connection failures also notify the retry policy.
A 30-second progress deadline also covers
connection startup, MediaSource operations and stalled reads.
Invalid responses, unsupported media types,
decoding errors and unrecoverable buffer errors require manual refresh.

MP4 playback remains muted as in the original player. MP4 volume controls
are not implemented.

See [VAPIX media streaming over HTTP](https://developer.axis.com/vapix/network-video/media-stream-over-http/)
and [SourceBuffer](https://developer.mozilla.org/en-US/docs/Web/API/SourceBuffer).

## Client stream information

The panel samples the active request once per second while expanded.
Unavailable values are omitted. Startup time runs from request activation
to the first playback report, not necessarily the first displayed video frame.
Uptime runs from that report. Automatic reconnect attempts are counted
for the player lifetime, independently of the existing refresh counter.

For video elements, `playbackMetrics.ts` reads browser playback-quality
counters and the buffered range containing the playhead. Playback frame
rate is the change in total minus dropped frames over elapsed wall time;
it is not the encoded frame rate or a direct display refresh measurement.
The first sample establishes the baseline. The first read after expanding
an existing panel may span the time since the previous sample. Browser
support varies.

HTTP MP4 reports codec identifiers from the actual response MIME type
when supplied, and bytes consumed by the HTTP reader. RTP playback counts
routed RTP and RTCP bytes, excluding WebSocket and network framing, and
selected RTP packets. Sequence discontinuities count unexpected sequence
numbers within a source and track, not missing packets or network loss.
Receive rate is measured in wall time and can vary with buffer backpressure.
It is not the encoded video bitrate.

RTP H.264 reports the active SPS profile and level and measures complete
timed pictures and NAL bytes over at least one second of media time.
A new decoding run clears the previous rates. AAC reports negotiated codec,
sample rate and channels, and measures complete audio access units over
media time. A discontinuity resets audio rates. The mute indicator reads
the actual media element when audio is selected or advertised.
RTP JPEG measures complete
reconstructed image sizes and presentation intervals; its renderer separately
reports drawn, skipped or undecodable images and the pending queue length.
HTTP JPEG and MJPEG remain browser-decoded images without frame counters.

See [VideoPlaybackQuality](https://developer.mozilla.org/en-US/docs/Web/API/VideoPlaybackQuality)
and the upstream [BoxBuilder](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/streams/src/components/mp4muxer/helpers/boxbuilder.ts)
for the original media-time measurement.

## Overlay geometry

`Dimensions` describes the intrinsic stream resolution and the visible
image rectangle in CSS pixels relative to the outer player container.
Overlays use the visible rectangle, excluding any black bars.

`videoDimensions.ts` calculates the rectangle without reading the DOM.
`videoDimensionObserver.ts` observes the current media element and container,
including intrinsic size changes, and disconnects when either is replaced.
`CustomPlayer` notifies the parent after layout changes, including when the
limiter changes the image position without changing its size.

## Verification

Run `yarn lint && yarn test && yarn build` in the `web` directory.
Player tests and their fixture notes are in the sibling `tests` directory.
`h264StreamTiming.test.mjs` exercises real libx264 pictures with variable
frame intervals and HRD timing through RTP parsing, picture assembly and
the track timeline. The [fixture notes](../tests/fixtures/h264-timing.md)
record the FFmpeg commands and reference timestamps. These tests do not
verify browser decoding or camera interoperability.

### Device acceptance

Run `yarn start` from the configured development environment in `web`.
Use a device configured for supported AAC audio and one without audio.
For video-only testing on an audio-capable device, request `audio=0`.
The last commit retaining the upstream comparison route is
[`096c787`](https://github.com/ErikMN/widget_wizard/commit/096c78714288be3c31836e026b53750a5707591b).
Check out that revision separately and run
`VITE_NATIVE_RTP_H264=0 yarn start` to compare with upstream.
Use the same device, stream settings, browser version and network.
Confirm both runs request equivalent media tracks before comparing results.

Check the original formats and AV1 where supported. Exercise Play,
Stop, Refresh, channel and resolution changes, FPS changes, page
visibility, snapshots, fullscreen and overlay geometry.
With the PTZ crosshair enabled, verify that dragging and wheel zoom do
not operate through the stopped image, and that both Play buttons work.
Repeat in fullscreen and mobile layouts, then check PTZ after restarting.
For H.264, include variable frame intervals and B-frames where
available. Check audio volume, startup synchronization and drift,
including an audio request on a device that advertises video only.
Check interrupted connections, manual recovery and enabled 503 retries.
For recording requests, seek near the beginning, middle and end,
compare current and buffered positions, and verify completion without
automatic replay. Include audio and video of unequal duration.

### MP4 fragment benchmark

Run `node benchmarks/mp4Fragments.mjs` from the `web` directory.
The benchmark measures the complete AVC and AAC sample writers, including
NAL length prefixes and MP4 fragment assembly, with prebuilt synthetic
payloads. Video samples contain four NAL units and exercise zero, positive
and negative composition offsets. The payloads are not decodable media.
Use this benchmark version on both revisions; results from the earlier
workload with a prebuilt mdat box are not directly comparable.
It warms up each workload and reports the median of seven runs.
Compare revisions on the same machine and Node.js version.
It does not measure browser decoding, camera latency or overall player
memory consumption.

### Performance comparison

Repeat startup measurements and run sustained playback with the
same settings in each implementation. Record device firmware, browser
version, resolution, frame rate, audio settings and test duration.

| Measurement    | Method                                                                     |
| -------------- | -------------------------------------------------------------------------- |
| Startup        | Time from Play to first displayed picture                                  |
| Latency        | Compare a visible clock in the camera scene and displayed video            |
| Playback       | Video element `getVideoPlaybackQuality()` frame counters                   |
| CPU and memory | Browser process or task manager, sampled during playback and after Stop    |
| Stability      | Repeated refreshes and sustained playback, noting stalls, errors and drift |

Compare the measurements under matching conditions, not just the
stream statistics displayed by the player. The panel reports media timing, client delivery rates and browser
frame counters, not browser CPU or memory consumption.
Record actual results; these instructions do not establish performance
or device compatibility by themselves.

## Upstream and licenses

The archived [Axis v13.3.3 source](https://github.com/AxisCommunications/media-stream-library-js/tree/v13.3.3)
is the comparison baseline.
The native player no longer uses its playback adapter.
The two upstream npm packages remain declared until dependency removal
and lockfile regeneration are verified.
The panel styling is adapted from
[media-stream-player v13.3.3](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/player/src/Stats.tsx).
The statistics icon comes from the existing `@mui/icons-material` dependency.
The Axis MIT notice is retained in the root `LICENSE` and
`web/public/LICENSE.axis.txt`, which Vite copies into web builds.
Retain the upstream copyright and license when adapting code.
