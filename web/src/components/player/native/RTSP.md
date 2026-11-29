# RTSP transport and JPEG playback

The RTSP protocol modules handle the connection and streaming protocol
independently of the player interface. Media handlers use them for playback.

## Connection and framing

`rtspWebSocket.ts` opens a binary WebSocket to the device. If the handshake
fails, it requests a fresh session token from `rtspwssession.cgi` and
tries once more. Both attempts and the token request share a 20-second
deadline. Closing cancels pending work and releases the connection.

`rtspMessage.ts` separates RTSP commands and replies from media packets,
even when a message arrives in several pieces. It limits incomplete
headers to 32 KiB and RTSP bodies to 1 MiB. These limits do not restrict
the browser's own WebSocket buffers.

## Session negotiation and retries

`sdp.ts` reads the media description returned by the camera, including
track control URLs, codecs, clock rates and audio channel counts.
Optional frame dimensions preserve compatibility with Axis JPEG
descriptions. A single track may use the description URL if its own
control URL is missing; multiple tracks must have distinct URLs.
The parser preserves whether the camera advertises session-wide control.

`rtspSession.ts` requests the description, sets up the selected tracks
and starts playback. Media handlers receive the negotiated tracks and
playback timing before receiving packets. The session routes packets
using the channel numbers returned by the camera and discards packets
received before PLAY succeeds.

The session waits at most ten seconds for a command reply, or less when
the advertised session timeout is shorter. Keepalive requests use half
the timeout, capped at 30 seconds, measured from the previous command's
send time. If no positive timeout is advertised, use 60 seconds as the
session timeout. Stop and failure cancel timers, attempt TEARDOWN and
close the connection. RTSP response errors retain the numeric status.
When the caller enables automatic retries, a completed 503 response
may retry the same command with a new CSeq. Follow the upstream
[retry policy](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/streams/src/utils/retry.ts):
at most twenty retries per session with an increasing 100 ms delay.
The retry window is at most 30 seconds from the original command and
never extends the remaining negotiated session lifetime. Honor numeric
Retry-After delays (RFC 2326 section 12.31); unsupported values or delays
outside the deadline fail without retrying early. Stop cancels delayed
commands. Other errors and unanswered commands are not retried.

## RTP and RTCP

`rtp.ts` extracts media data, sequence numbers and timestamps from RTP
packets without copying the payload. `rtcp.ts` reads sender reports for
later audio and video synchronization, and goodbye messages that identify
ended sources. Both validate packet boundaries; decoding, timing and
handling missing packets belong to the media handlers.

`rtcpClock.ts` calculates the initial offset between two RTP clock anchors
from their sender reports (RFC 3550 sections 4, 5.1 and 6.4.1).
It requires a matching source for each report and a common NTP reference
clock. RTP and NTP wraparound are handled using relative integer times.
The result is rounded once to the target clock ticks and may be negative.
The caller must choose a common media origin before generating MP4.
Report collection belongs to the track clock. Ongoing clock drift
correction is not implemented.
See the upstream [MP4 muxer](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/streams/src/components/mp4muxer/index.ts)
for its use of NTP presentation times.

`rtcpTrackClock.ts` retains one sender report per selected track for initial
synchronization. Before the RTP source is known, only the latest usable
report is retained; a report from another source is discarded when the
track binds. Use the RTP timestamp of the timed sample chosen for
alignment, which may differ from the first packet received. Once a matching
report is retained for a bound source, later reports cannot change it.
An all-zero NTP timestamp is unavailable (RFC 3550 section 6.4.1).
Missing reports leave the anchor unavailable rather than guessing from
packet arrival times. The caller owns the startup deadline, source
termination and cleanup. Create a new clock after a seek or reconnect.
The native audio and video coordinator uses these anchors for initial
alignment. Later sender reports do not adjust the running media clock.

## RTP JPEG

The helpers in `rtsp/jpeg` rebuild complete JPEG images from RTP fragments.
They retain the Axis dimension fallback, support generated and transmitted
quantization tables, and discard incomplete frames instead of passing them
to the browser. Fragments are retained only for the current frame, with
limits on scan size, packet storage and fragment count. The assembler
expects packets in order, as provided by the WebSocket connection.

The JPEG tables are adapted from the Axis
[JPEG decoder](https://github.com/AxisCommunications/media-stream-library-js/tree/v13.3.3/streams/src/components/jpegdepay)
and follow [RFC 2435](https://www.rfc-editor.org/rfc/rfc2435.html).
See the [license notices](README.md#upstream-and-licenses).

`jpegStream.ts` selects the JPEG video track and owns its session and
renderer. `jpegCanvas.ts` uses the browser's image decoder and presents
images according to their RTP timestamps. Only one decode runs at a time.
Older images that are already due are skipped when drawing falls behind.
Waiting images are limited to 120 frames or 32 MiB; exceeding either
limit ends playback. The renderer uses the approach of the Axis
[canvas sink](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/streams/src/components/canvas/index.ts)
but releases image resources and cancels scheduled drawing on stop.
`RtpJpegCanvas.tsx` reports actual dimensions after the first successful
draw and whenever they change. A goodbye from the active source closes
the session and lets the renderer finish queued images before notifying
the application. Live completion, transport interruptions and progress
timeouts can request a new session. Recordings do not request replay.
Within an RTSP session only opted-in 503 command failures retry.
Protocol and codec failures remain terminal.

The renderer resets its clock and discards obsolete queued images when
timestamps move backwards or live images would be scheduled more than
two seconds ahead. Live playback ends if no image is drawn within
30 seconds of PLAY or the last successful draw, even if RTSP keepalive
requests still succeed. Requests with a `recordingid` also require a first successful draw
within 30 seconds of PLAY. After the first draw, recording playback
retains forward timing gaps and has a 30-second deadline per decode
rather than a live inactivity deadline. Goodbye packets must match a
source observed in RTP. These are player recovery policies,
not RTSP protocol limits.

Interlaced fields are not combined into full frames.

## Recording clock

`rtsp/recordingClock.ts` reads numeric NPT ranges and matching RTP-Info
entries from the PLAY response. RFC 2326 relates the returned range
start to the RTP timestamp, not necessarily the timestamp of the first
packet. Compare absolute media control URLs using the RTSP default
port and case-insensitive host names, without changing paths or queries.
The upstream [RTSP session](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/streams/src/components/rtsp-session/index.ts)
also forwards the actual PLAY range to the caller.

Map an emitted picture's RTP timestamp and MP4 presentation time to
the recording clock. This accounts for a delayed first picture and
decode lead without shifting the MP4 timestamps. This assumes normal
forward playback. The caller must ensure the reference is within
half an RTP timestamp cycle of the picture; modular arithmetic cannot
detect a reference more than half a cycle away. Missing, live,
ambiguous or unsupported metadata does not establish a mapping.
A numeric open-ended range alone does not distinguish live playback
from a recording.

This helper is independent of transport and MediaSource.
The H.264 pipeline uses the selected video control URI and the first
emitted IDR, including when synchronized output starts on an audio
packet or sender report. It reports the resulting clock once, before
submitting the first media batch. Missing metadata does not prevent
playback and does not create a guessed recording timeline.
The application requests this clock for VAPIX `recordingid` requests,
not for live streams. Current and buffered positions use the same
mapping relative to the returned range start. A seek replaces the
request and creates a fresh session, timeline and sink.
The controls require a known timeline and finite positive duration
before seeking or displaying seek timestamps. Playback reports retain
a single recording clock, including if it arrives after playback starts.
Actual recording playback still needs device testing.
See [RFC 2326](https://www.rfc-editor.org/rfc/rfc2326.html)
(sections 3.2, 3.6 and 12.33), [RFC 3986 section 3.2.2](https://www.rfc-editor.org/rfc/rfc3986.html#section-3.2.2)
and [VAPIX recording playback](https://developer.axis.com/vapix/network-video/edge-storage-api/).

## Scope and references

Multiple selected tracks require session-wide control. RTSP command
authentication and separate sessions for individual tracks are outside
the current browser transport scope. Native playback supports the
opt-in 503 retry policy described above. Established WebSocket connection
interruptions and live progress timeouts can request a bounded reconnect.
Initial handshake and authentication failures remain terminal.

See the [VAPIX streaming documentation](https://developer.axis.com/vapix/network-video/video-streaming/),
the [Axis WebSocket implementation](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/streams/src/components/ws-source/openwebsocket.ts),
[RFC 2326](https://www.rfc-editor.org/rfc/rfc2326.html),
[RFC 3550](https://www.rfc-editor.org/rfc/rfc3550.html),
[RFC 3551](https://www.rfc-editor.org/rfc/rfc3551.html) and
[RFC 8866](https://www.rfc-editor.org/rfc/rfc8866.html).
