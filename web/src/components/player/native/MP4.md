# MP4 generation and audio synchronization

The RTSP player packages compressed H.264 and optional AAC into
fragmented MP4 for MediaSource. The browser decodes the samples.
For the HTTP path, the device already provides the MP4 container.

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

## MediaSource sink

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

## Initial audio and video alignment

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

## RTSP H.264 pipeline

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
live startup fallback described in [the playback scope](README.md#playback-scope). Video drains final timing only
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
