# Video player

Widget Wizard displays live video and draws widgets over the visible image.
The native player replaces the archived Axis streaming libraries while
preserving the existing player controls and overlay behavior.

## Responsibilities

`VideoPlayer` handles authorization, fullscreen and overlay geometry.
`CustomPlayer` owns settings, playback intent and controls.
`PlaybackArea.tsx` selects the playback component and forwards its media ref.
Each playback component owns its connection and cleanup.

| Format | Transport | Element | Implementation |
| --- | --- | --- | --- |
| `MP4_H264` | HTTP MP4 | Video | Native |
| `MP4_AV1` | HTTP MP4 | Video | Native |
| `RTP_H264` | RTSP over WebSocket | Video | Native |
| `RTP_JPEG` | RTSP over WebSocket | Canvas | Native |
| `MJPEG` | HTTP MJPEG | Image | Native |
| `JPEG` | HTTP still image | Image | Native |

The format identifiers, media element types and request settings are defined
in `types.ts`. The five original format identifiers remain compatible with
saved settings; `MP4_AV1` is new.

All formats use native playback.
Run `yarn start` from the configured web development environment,
or `yarn build` for a test deployment.
Select RTP H.264 in the player. H.264 requests audio by default.
An explicit VAPIX `audio=0` parameter requests video-only playback.
If no supported AAC track is advertised, continue with video only.
If live startup has valid timed video but cannot synchronize audio
before the deadline or startup queue limit, retry once in a fresh
session with audio disabled. No such fallback changes a recording or
an already initialized stream.
When an audio track is selected, the volume slider becomes available.
The video starts muted to allow autoplay, then attempts to restore the preferred volume.
Recording playback and native measurements need device validation.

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

## Playback lifecycle

A `PlaybackRequest` identifies the format, host, parameters, refresh
count, playback state and RTSP seek offset. Changing the request
invalidates previous playback properties.
`usePlaybackProperties.ts` ignores reports from inactive or terminated
requests and retains the last known aspect ratio while a stream starts.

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
report dimensions only. HTTP MP4 also reports an open-ended media
timeline. Neither supplies a placeholder volume.

Stopping or hiding the page closes the connection. Returning to the
page restarts playback only if the user has not pressed Stop.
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
the live progress bar, which reads the browser's buffered ranges.
HTTP MP4 does not support recording seeks.
H.264 and AV1 share `httpMp4Stream.ts`, which owns the
HTTP request and MediaSource. The browser parses and decodes the
fragmented MP4 data using the response MIME type.

Each buffer append or removal completes before another begins.
The helper retains about ten seconds of played media and pauses reading
when more than ten seconds are buffered ahead of the playhead.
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

## AAC configuration

`rtsp/aac/aacFormat.ts` validates the AAC-hbr RTP format used by Axis.
It reads AudioSpecificConfig (ISO/IEC 14496-3) and verifies the SDP
sample rate, channels and any declared constant duration. Main and LC
mono or stereo audio are supported, with 960 or 1024 samples per frame.
The original decoder configuration bytes are retained for MP4.
Interleaving, SBR, program configuration elements and alternative
AU header layouts are not supported. This is the non-interleaved
Axis subset of AAC-hbr, not full RFC 3640 mode conformance.
See [RFC 3640](https://www.rfc-editor.org/rfc/rfc3640.html#section-3.3.6),
[Axis SDP examples](https://developer.axis.com/vapix/network-video/video-streaming/),
and the upstream [AAC settings](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/streams/src/components/mp4muxer/helpers/aacSettings.ts).

`rtsp/aac/aacDepacketizer.ts` uses each AU header to split concatenated
frames and reassemble fragmented frames. RFC 3640 limits one AAC-hbr AU
to 8191 bytes; only one fragment is retained. A damaged timestamp is
discarded, and the next valid AU marks a discontinuity. The RTP clock
and declared frame duration determine each AU timestamp, including
wraparound. No interval is stretched to replace lost audio.

`rtsp/aac/aacTrackTiming.ts` extends complete AU timestamps into a
track-relative decode timeline in audio clock ticks. The first AU starts
at zero. Decode and presentation times are identical, and each sample
keeps its negotiated duration. Marked forward gaps are preserved, not
filled with silence. As in the depacketizer, forward gaps must be shorter
than half an RTP timestamp cycle. The modular timestamps alone cannot
distinguish longer gaps or a clock reset from valid timing. Overlap
within that range, unmarked gaps and source changes close the timeline.
Complete samples are emitted immediately without buffering.
Create a new timeline after a seek or reconnect. The caller synchronizes
its origin with the video track before muxing (RFC 3640 section 3.2).

The [AAC fixture notes](../../../../tests/fixtures/aac-timing.md) describe
the real FFmpeg frames used in the depacketizer regression tests.
See also the upstream [AAC parser](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/streams/src/components/aacdepay/parser.ts).

## Native MP4 generation

`mp4/mp4Boxes.ts` writes bounded big-endian ISO BMFF boxes.
`mp4/avcInitialization.ts` constructs the initialization segment for
one AVC video track at 90 kHz, using the active SPS and PPS rather than
the SDP profile hint. The movie has empty sample tables and a track
extends box. The AVC configuration uses four-byte NAL lengths and
includes chroma and bit-depth fields for supported extended profiles.
The reported MIME codec comes from the parsed SPS.
An optional AAC track uses `mp4/aacTrack.ts` to write the audio sample
entry and elementary stream descriptors, preserving AudioSpecificConfig.
Its timescale is the negotiated sample rate. The movie includes both
track extensions and codec names. Rates above 65535 Hz cannot fit this
version of the audio sample entry and are rejected.
ISO/IEC 14496-1 defines the descriptor syntax.

`mp4/aacMediaSegment.ts` writes one AAC access unit per movie fragment.
The decode time uses audio clock ticks and equals the presentation time.
The caller provides the decode time relative to the common media origin.
`mp4/mp4SampleFragment.ts` supplies the shared fragment box layout.

`mp4/avcMediaSegment.ts` writes one timed picture per movie fragment.
It uses a 64-bit decode time relative to an explicit common media origin,
with a signed composition offset when necessary. Each track run carries
its duration, size, random access flags and movie-relative data offset.
NAL units have four-byte length prefixes; SPS and PPS are omitted from
samples because the avc1 initialization segment contains the active sets.

`mp4/avcMuxer.ts` emits initialization before the first IDR of each
track timing run, including changes of active parameter sets. For video-only output it chooses
the media origin from the first sample's earliest timestamp. It retains
that origin and the fragment sequence across subsequent runs. Decode intervals
must not overlap; gaps between runs remain intact. Later samples must
not precede the origin. The caller needs a new muxer for a new session
or seek.

For combined AVC and AAC, `mp4/mp4MediaOrigin.ts` chooses the earliest
initial decode or presentation time after applying the RTCP audio
offset. The two track origins use their own timescales. Conversion
rounds down, introducing less than one additional tick in the converted
clock. The origin remains fixed across decoding runs.

The muxer owns a copy of the AAC settings and common origin. It emits
both track descriptions before the first video fragment and requires
that initialization before accepting audio. Both tracks share one
fragment sequence while retaining independent decode intervals.
With combined output, video restarts repeat both track descriptions
without resetting the muxer's audio clock. The caller orders input within each track and
retains initial audio until video initialization. The muxer does not
buffer or resynchronize samples.

Only video IDR pictures report random access times and decoding-run
boundaries for the buffer manager. This does not guarantee uninterrupted
browser decoding: MSE section 5.5.8 can reset random access requirements
for all tracks in a SourceBuffer after a decode timestamp discontinuity.
Buffered ranges can also reflect the intersection of the track ranges.
For a dedicated SourceBuffer per track, set `separateTracks` to emit independent
initialization segments with `video/mp4` and `audio/mp4` MIME types.
The first video sample emits both initializations before its fragment.
Subsequent video runs repeat only video initialization, leaving the
audio decoder description unchanged. Track identifiers, fragment
sequence numbers and the common media origin are preserved. Each
separate stream has increasing sequence numbers with gaps for fragments
of the other track.
The shared movie box writer in `mp4/mp4Initialization.ts` is used for
single-track and combined initialization segments.
Separate fragments carry an explicit track identifier. Audio fragments
also report their random access timestamp and whether they begin a
discontinuity, without changing their media times.

`mp4/mp4Sink.ts` accepts the existing single-buffer output or explicit
`separateTracks` mode. Each selected track has its own SourceBuffer
and append queue. Allocate every selected SourceBuffer before appending
any initialization segment. Browsers may reject additional buffers
once their demuxer is initialized (see MSE addSourceBuffer and
[Chromium ChunkDemuxer::AddId](https://chromium.googlesource.com/chromium/src/media/+/master/filters/chunk_demuxer.cc)).
Wait for all selected initialization segments before allocating buffers;
if allocation fails, stop without appending a partially initialized stream.
Browser operations are serialized across buffers,
alternating between tracks that can progress. A full video buffer
does not block audio appends. The WebSocket producer cannot wait for
the playhead, so a shared limit of 512 pending segments or 64 MiB
includes queued and active appends. Overflow rejects the entire batch.

MSE coded frame removal can extend to the next random access point
(section 5.5.9). Eviction and the single quota retry use only appended,
still-buffered random access timestamps safely behind the playhead:
IDRs for video and independent AAC samples for audio. A margin of
one video clock tick accounts for timestamp rounding. Quota recovery
reads fresh buffered ranges because prepare append may already have
evicted coded frames (MSE section 5.5.4).

Count the actual buffered duration ahead for each track, not the
span across gaps. When waiting, consider the first common buffered
range. Each selected range that starts after the playhead must begin
at a confirmed run boundary, even when the other track starts later.
Do not skip temporary reorder gaps.
Unresolved gaps fail through the playback deadline.

Codec changes require a supported initialization segment and
SourceBuffer.changeType on the affected track. Finish drains both
queues before endOfStream. In separate-track mode drain the bounded
final queue without the buffer-ahead limit after both producers finish.
Otherwise the shorter track can stall playback before endOfStream,
which is when MSE extends the final buffered intersection
(section 10.2). Gap handling follows that final intersection but
still requires confirmed run boundaries. Quota handling remains
active. If only one selected track has samples,
finish fails rather than waiting for a blocked queue to drain.
An empty stream completes without waiting for video. Stop discards
queued media and releases the URL. Browser validation of gap handling,
random access boundaries and signed composition offsets remains necessary.

See [Media Source Extensions](https://www.w3.org/TR/media-source-2/).
The upstream [hls.js buffer operation queue](https://github.com/video-dev/hls.js/blob/v1.6.15/src/controller/buffer-operation-queue.ts)
is an established example of separate per-track operation queues.
This sink uses a smaller serialized scheduler for pushed RTSP media.

`rtsp/avSync.ts` coordinates initial AVC and AAC synchronization before
either track reaches the sink. It waits for the first timed sample of
each track and matching RTCP sender reports. Alignment uses the RTP
timestamp of the first emitted picture and translates the resulting
origin back to the extended video timeline. This avoids reconstructing
a distant RTP clock zero after discarded decoding runs.
While waiting, count at most 512 resulting MP4 segments, including
initialization at every video run, and 32 MiB of media and parameter
set bytes. Check the actual output against a 64 MiB limit before
returning the startup batch. The coordinator and sink share the MP4
queue limits in `mp4/mp4QueueLimits.ts`, so the batch fits an empty
default sink queue. Overflow or incomplete startup at finish closes the
coordinator rather than guessing an offset. The caller owns the
startup deadline and must handle the resulting batch.
After synchronization, samples are muxed immediately into separate
tracks with a fixed common origin. This assumes a shared NTP clock and
does not correct ongoing clock drift. The caller handles source
termination and creates a new coordinator after seeking or reconnecting.
See [RFC 3550 section 6.4.1](https://www.rfc-editor.org/rfc/rfc3550.html#section-6.4.1)
and the upstream [MP4 muxer](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/streams/src/components/mp4muxer/index.ts)
for sender report based alignment.

`rtsp/h264/h264VideoStream.ts` connects the RTSP session, access unit
assembler, track timeline, AVC muxer and sink.
It selects H.264 at 90 kHz with a supported packetization mode.
The optional `audio: true` setting requests AAC-hbr audio when the
description and browser support it and aggregate RTSP control is available.
The caller must request audio in the stream URL.
If no audio track can be selected, continue with video alone.
Create the sink for the selected tracks after SETUP.
When both tracks are selected, the synchronization coordinator supplies
separate MP4 streams to the sink.
A source change on either selected track ends playback rather than
combining independent clocks. Recoverable video timing errors discard
the affected run and wait for another IDR without reconnecting.
Playback must advance within 30 seconds, including while awaiting
initial sender reports. Bind each source on its first selected RTP
packet so unrelated reports cannot replace its matching report while
media is being assembled. Each selected source ends independently at
RTCP goodbye. A source ending without a timed sample and matching
report fails immediately when audio is selected, except for the bounded
live startup fallback described above. Video drains final timing only
after an undamaged end-of-stream NAL; audio discards any partial AU.
Known durations are used without inventing a final interval. The session
and sink finish normally only after both selected sources have ended.
After synchronized output starts, a stalled remaining track fails rather
than silently dropping audio. Normal recording completion does not
request automatic replay.
A long unmatched tail can still exceed the pending queue limit before
both sources end; fail rather than buffer without a bound.
`RtpH264Video.tsx` owns the video element and reports intrinsic
dimensions on playback and resize. Live streams report the media
element clock with no recording range. The existing controls use this
clock and the element's buffered ranges for the live progress bar.
When an audio track is selected it also reports the current effective
volume, initially zero, for the existing controls. Playback listeners
are removed when the stream ends or the request is replaced.
The VAPIX audio request is set by `PlaybackArea.tsx`;
see [VAPIX video streaming](https://developer.axis.com/vapix/network-video/video-streaming/).
The VAPIX DESCRIBE example omits the mandatory `streamtype` parameter
(see [RFC 3640 section 4.1](https://www.rfc-editor.org/rfc/rfc3640.html#section-4.1)),
whereas the multicast examples include it. The generic AAC parser
requires this parameter by default. The VAPIX playback path explicitly
allows its omission, but still validates the AAC-hbr mode, AU header
layout and decoder configuration. A conflicting streamtype is rejected.

See [W3C ISO BMFF byte stream format](https://www.w3.org/TR/mse-byte-stream-format-isobmff/),
ISO/IEC 14496-12 and ISO/IEC 14496-15, and the upstream
[MP4 helpers](https://github.com/AxisCommunications/media-stream-library-js/tree/v13.3.3/streams/src/components/mp4muxer/helpers).


## RTSP playback

The RTSP protocol modules handle the connection and streaming protocol
independently of the player interface. Media handlers use them for playback.

`rtspWebSocket.ts` opens a binary WebSocket to the device. If the handshake
fails, it requests a fresh session token from `rtspwssession.cgi` and
tries once more. Both attempts and the token request share a 20-second
deadline. Closing cancels pending work and releases the connection.

`rtspMessage.ts` separates RTSP commands and replies from media packets,
even when a message arrives in several pieces. It limits incomplete
headers to 32 KiB and RTSP bodies to 1 MiB. These limits do not restrict
the browser's own WebSocket buffers.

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

The helpers in `rtsp/jpeg` rebuild complete JPEG images from RTP fragments.
They retain the Axis dimension fallback, support generated and transmitted
quantization tables, and discard incomplete frames instead of passing them
to the browser. Fragments are retained only for the current frame, with
limits on scan size, packet storage and fragment count. The assembler
expects packets in order, as provided by the WebSocket connection.

The JPEG tables are adapted from the Axis
[JPEG decoder](https://github.com/AxisCommunications/media-stream-library-js/tree/v13.3.3/streams/src/components/jpegdepay)
and follow [RFC 2435](https://www.rfc-editor.org/rfc/rfc2435.html).
The Axis MIT notice is retained as described below.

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

The H.264 depacketizer in `rtsp/h264/h264Depacketizer.ts` collects NAL
units from single, aggregated and fragmented RTP packets in transmission
order. It supports packetization modes zero and one. A marker, timestamp
change or end of sequence or stream releases a batch of NAL units, not
necessarily a complete picture.
Missing packets or malformed fragments discard the affected batch and flag
a discontinuity on the next output. Retained batches have byte, packet
and NAL count limits.
The implementation follows [RFC 6184](https://www.rfc-editor.org/rfc/rfc6184.html)
and references the [Axis H.264 depayloader](https://github.com/AxisCommunications/media-stream-library-js/tree/v13.3.3/streams/src/components/h264depay).
Empty fragments are allowed, but complete NAL units need payload data
except for the end of sequence and end of stream markers defined in
[H.264](https://www.itu.int/rec/T-REC-H.264/en).
The H.264 parameter set helpers read the SPS fields for codec identification,
cropped picture dimensions and slice header parsing. The SPS reference
frame count is bounded to 16. The PPS parser reads mandatory syntax,
including slice group maps, reference indices and quantization fields.
The SDP format parser retains multiple parameter sets by identifier and
permits streams that supply them in-band.
See [H.264](https://www.itu.int/rec/T-REC-H.264/en) and the
[Axis SPS and decoder configuration helpers](https://github.com/AxisCommunications/media-stream-library-js/tree/v13.3.3/streams/src/components/mp4muxer/helpers).
The parameter set store in `h264Configuration.ts` selects the SPS and
PPS referenced by a slice. It owns their bytes, preserves unchanged entries
and validates quantization and slice group bounds against the selected SPS.
Either set may arrive first; a missing set prevents configuration selection.
The caller must create a new store when the RTP source changes.

`h264SliceHeader.ts` reads picture identification fields from at most 36
RBSP bytes of a slice. It supports ordinary AVC slice headers and data
partition A, including picture order counts, field coding and colour planes.
The primary picture comparison follows H.264 section 7.4.1.2.4 rather
than using the first macroblock address as a picture boundary.
`h264AccessUnit.ts` uses these headers and the NAL ordering rules in
H.264 sections 7.4.1.2.3 and 7.4.1.2.4 to assemble pictures in decoding
order. A following picture or non-picture boundary completes the pending
picture, independent of RTP markers. With missing markers the depacketizer
may delay delivery by another timestamp. End of sequence and end of stream
NAL units with the picture timestamp release the final picture without a
marker. At a caller-confirmed clean end, the assembler's `finish`
drains the depacketizer and then the pending picture, even without a
final marker. It returns undefined for a damaged tail rather than
claiming a clean end; the sample timeline must then be aborted.
For an RTCP goodbye, use `finish(true)` to require an undamaged
end-of-stream NAL (type 11). End of sequence alone is not sufficient.
Call `abort` on loss of the transport, user stop or a failed session.
An RTP marker or RTCP goodbye alone cannot establish completeness.
The caller must determine whether completion is clean.

After startup, loss or configuration change, the assembler waits for an
IDR with an observed start boundary and macroblock zero. This rejects
pictures that start before reception without claiming to validate coded
macroblocks. It retains the last successfully parsed parameter sets for
the same source after ordinary packet loss and resets them to SDP on source
change. If parsing an SPS or PPS update fails, it invalidates all sets of
that type because the identifier may be unreliable. Recovery then requires
a valid replacement of the referenced set. An entirely lost in-band
update cannot be detected from slice headers alone (RFC 6184 section 8.4).
Picture storage remains bounded across batches. Data partitioning,
redundant slices and extended AVC NAL types are not supported by assembly.

The SPS parser reads the timing fields in H.264 Annex E through
`h264Vui.ts`: the VUI clock, HRD delay lengths and buffer counts, low-delay
flag and picture reordering limits. Only explicitly signalled values are
retained in the parsed SPS. The timing layer derives the reordering default
when needed.

`h264Timing.ts` extends the 32-bit RTP presentation timestamps in their
original decoding order, using the 90 kHz clock required by RFC 6184.
It preserves non-monotonic timestamps and wraparound without inventing
frame durations. The clock starts at zero for each RTP source and survives
picture loss or configuration changes within that source. Create a new
clock for a new session or seek. The result is a signed integer in RTP
clock ticks relative to the first received picture. It may be negative.
Adjacent timestamps must differ by less than half the clock range
(about 6 hours and 38 minutes); longer gaps are ambiguous.

RTP timestamps specify presentation time, not decode time. The Axis
[MP4 box builder](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/streams/src/components/mp4muxer/helpers/boxbuilder.ts)
derives durations from adjacent RTP timestamps, which is insufficient for
reordered pictures.

Without HRD, `h264SampleTiming.ts` constructs a decode schedule for
progressive video. When the SPS signals picture structures, every
access unit must contain picture timing SEI with `pic_struct` equal to
zero (a single progressive frame, H.264 Annex D.2.3 and Table D-1).
Missing, malformed or unsupported structures close the timeline.
A single frame retains the two-clock-tick cadence when fixed frame
timing is declared (Annex E, Table E-6).
`h264ReorderLimit.ts` uses the explicit SPS restriction when present.
Otherwise it infers zero for the profiles and constraint flag specified
in Annex E.2.1, or MaxDpbFrames from Annex A and the coded
picture size for ordinary AVC profiles. The inferred DPB size must
accommodate the SPS reference frame count. A missing restriction does not
by itself mean that pictures are not reordered. Full profile and level
conformance is not checked.

Picture order count (POC) type 2 guarantees identical decoding and output
order (H.264 section 8.2.1.3, Note 3), even if the DPB allows reordering.
POC type 2 and a zero reordering limit require strictly increasing
presentation timestamps, including with HRD. Nonzero known limits
also constrain HRD output order independently of removal timing.
Without HRD, it permits variable frame intervals and does not require
a known reordering bound. Inferred DPB limits are still checked when
available. For non-reordered playback without HRD, decode and
presentation times are equal.
The next picture determines the preceding sample's duration. At a clean
end, use a supplied final duration or the declared fixed frame interval,
rounded to the nearest RTP tick, if every received timestamp agrees
with that cadence. If neither is known, omit the untimed sample.
For reordered pictures with a declared fixed frame cadence, decode
times are spaced at this cadence with a lead equal to the reordering
bound. Fractional frame intervals are rounded
at each boundary to avoid cumulative drift. Presentation times remain
the original RTP times. Timestamp errors relative to the declared
cadence must all fit within one RTP tick, even in decoding order.
The number of reordered pictures is bounded.

Without fixed timing, `h264VariableTiming.ts` uses the SPS reordering
bound to determine when consecutive presentation times are known.
It retains pictures in decoding order and sorts their timestamps
separately. When the sorted queue contains the bound plus two
timestamps, no subsequent picture can precede the second timestamp
without exceeding the bound (Annex E.2.1). The first picture's
presentation duration is then known. Once durations are available,
pictures are released in decoding order, with consecutive decode times
starting at the first RTP PTS. This preserves each picture's display
interval without assuming a frame rate. Decode times can be later
than presentation times; the MP4 writer must use signed composition
offsets where needed. See ISO/IEC 14496-12 and
[ETSI TS 103 285](https://www.etsi.org/deliver/etsi_ts/103200_103299/103285/01.04.01_60/ts_103285v010401p.pdf).

The reordering bound is not a bound on the number of pictures waiting
behind a decode-order dependency. Variable timing retains at most 256
pictures and 32 MiB of NAL data. Exceeding either limit closes the run.
A call to the sample timeline can release several samples. At a clean
end, a supplied final duration belongs to the last picture in
presentation order for variable timing. If it is unknown, the untimed
picture and all later pictures in decoding order are omitted.
On interruption, abort the timeline without flushing it.

These are playback decode times, not recovered sender DTS. All times
are in 90 kHz ticks; initial decode times may be negative. The MP4
muxer chooses a common non-negative media timeline without losing
presentation offsets. Durations must fit MP4 unsigned 32-bit fields.
Composition offsets must fit an unsigned 32-bit field when nonnegative
or a signed 32-bit field when negative. A track run containing negative
offsets uses version one; split runs if an unsigned offset would not
fit there. Sample end times must remain exact integers.
A rejected sample closes the timeline and discards pending data. Create
a new timeline at each discontinuity rather than timing samples across
the loss. Without HRD, streams for which reordering is possible still
require a known bound. Unknown level defaults are not guessed.

`h264Sei.ts` reads buffering period and picture timing messages from an
assembled access unit using its selected SPS (H.264 Annex D). It retains
initial buffer delays in 90 kHz ticks, removal and output delays in VUI
clock ticks, and picture structure. A buffering period must be the first
SEI message. Timing messages require the corresponding SPS signalling.
Unrelated messages are skipped by payload length. Clock timestamp fields
are read but not used for media timing. Nested SEI and reserved payload
extensions are not supported. Missing messages are reported as absent,
even when required by the SPS; the timing consumer must handle loss.
Full HRD buffer conformance and clock timestamp semantics are not checked.

`h264HrdTiming.ts` uses picture timing SEI to derive decode times for
progressive pictures when HRD timing is present.
Equation C-12 relates DPB output to actual CPB removal time.
The DPB output delay is converted to RTP clock ticks and subtracted
from PTS. Without low-delay HRD, the CPB removal counter checks the
interval between pictures, including wraparound and the reset after
a buffering period. Intervals must be shorter than one counter cycle. Both timing paths assume that
RTP timestamps quantize the same display clock as the bitstream timing,
with a constant origin difference. The shared check in `h264Timing.ts`
bounds the full range of rounding errors to less than one RTP tick,
even across buffering periods. Inconsistent clocks are rejected.
This is a requirement of our timing model, not a general RTP requirement
(see RFC 6184 section 5.1). Sample duration comes from the following
decode time, so variable-rate reordered pictures are supported
when their timing is signalled. No explicit reordering bound is needed
for this path. Missing or inconsistent SEI closes the timeline.

Low-delay HRD permits actual removal later than the nominal time
(Annex C.1.2, equations C-10 and C-11). The same DPB output delay
determines the decode time, but nominal CPB counters cannot verify
actual removal intervals. In low-delay mode we therefore check the
resulting decode times for strict increase and representable sample
timing, not their agreement with nominal CPB counters or the clock
quantization check. The original RTP PTS remains authoritative.

This is not a full HRD simulation; initial buffer arrival delays do
not establish the RTP timeline. Field and repeated picture structures
remain unsupported. The final HRD sample requires a supplied decode
duration; the next actual CPB removal time cannot be inferred.

`h264TrackTiming.ts` owns the presentation clock and successive sample
timelines for one RTP source. A loss or configuration change aborts the
previous run and starts another at an IDR. The first returned sample
marks the new run, including recovery from a timing error unknown to
the assembler. The track retains the end of emitted samples only.
If the new run's decode lead would overlap the previous decode
interval, shift all its decode times by the minimum required amount.
Recalculate composition offsets, retaining PTS and durations.
Reject presentation overlap with a preceding run rather than shifting
the sender clock. HRD durations measure decode intervals, so for HRD
only the greatest emitted PTS is a known presentation boundary. The
MP4 coded frame intervals still require browser verification.
Picture timing failures raise `H264TimingError` after discarding the
run, so the caller can wait for another IDR. Unsupported configurations
and independent clocks remain session errors. Positive gaps are retained. A seek, reconnect or
source change requires a new track timeline; the caller must establish
the relation between independent clocks before muxing or synchronizing
audio. A clean completion drains the assembler before finishing this
timeline; an interruption aborts it instead.

Reordered streams without a known reordering bound or usable HRD
timing remain unsupported. Optional PPS extensions and the remaining
slice syntax are not interpreted.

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

The panel styling and icon are adapted from
[media-stream-player v13.3.3](https://github.com/AxisCommunications/media-stream-library-js/blob/v13.3.3/player/src/Stats.tsx).
The upstream MIT notice is retained in the root `LICENSE` and
`web/public/LICENSE.axis.txt`, which Vite copies into web builds.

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
`h264StreamTiming.test.mjs` exercises real libx264 pictures with variable
frame intervals and HRD timing through RTP parsing, picture assembly and
the track timeline. The [fixture notes](../../../../tests/fixtures/h264-timing.md)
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
For H.264, include variable frame intervals and B-frames where
available. Check audio volume, startup synchronization and drift,
including an audio request on a device that advertises video only.
Check interrupted connections, manual recovery and enabled 503 retries.
For recording requests, seek near the beginning, middle and end,
compare current and buffered positions, and verify completion without
automatic replay. Include audio and video of unequal duration.

### Performance comparison

Repeat startup measurements and run sustained playback with the
same settings in each implementation. Record device firmware, browser
version, resolution, frame rate, audio settings and test duration.

| Measurement | Method |
| --- | --- |
| Startup | Time from Play to first displayed picture |
| Latency | Compare a visible clock in the camera scene and displayed video |
| Playback | Video element `getVideoPlaybackQuality()` frame counters |
| CPU and memory | Browser process or task manager, sampled during playback and after Stop |
| Stability | Repeated refreshes and sustained playback, noting stalls, errors and drift |

Compare the measurements under matching conditions, not just the
stream statistics displayed by the player. The latter measure encoded
media time and do not represent browser resource consumption.
Record actual results; these instructions do not establish performance
or device compatibility by themselves.

The archived [Axis v13.3.3 source](https://github.com/AxisCommunications/media-stream-library-js/tree/v13.3.3)
is the comparison baseline. Retain upstream copyright and MIT notices
when adapting code.

