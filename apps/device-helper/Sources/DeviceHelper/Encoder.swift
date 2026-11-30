import CoreMedia
import CoreVideo
import Foundation
import IOSurface
import VideoToolbox

// Framebuffer IOSurface → H.264 with VideoToolbox, tuned for latency: real-time, no frame
// reordering (no B-frames), low-latency rate control, a keyframe at least every two seconds and on
// request. Output units go straight to stdout in AVCC form; `config` (the avcC record) goes first
// and again whenever the encoder's parameter sets change.

final class Encoder: @unchecked Sendable {
    /// The pacing ceiling and the rate the encoder is told to expect.
    static let framesPerSecond = 60
    /// A keyframe at least this often, so a decoder that lost its place recovers.
    static let keyframeIntervalSeconds = 2
    /// Bits per pixel per frame for the average bit rate, with a floor and a ceiling.
    private static let bitsPerPixelFrame = 0.06
    private static let minBitRate = 2_000_000.0
    private static let maxBitRate = 24_000_000.0
    /// Frames handed to VideoToolbox and not yet output: past this, new frames are dropped
    /// instead of queueing latency.
    private static let maxInFlight = 3
    private static let microsecondsPerSecond: Int32 = 1_000_000

    private let lock = NSLock()
    private var session: VTCompressionSession?
    private var width: Int32 = 0
    private var height: Int32 = 0
    private var forceKeyframe = true
    private var inFlight = 0
    /// Outputs of frames encoded before a pause are dropped; resume starts a new generation.
    private var generation = 0
    private var paused = false
    private var lastAvcC: Data?
    private let started = DispatchTime.now().uptimeNanoseconds

    private func nowMicroseconds() -> Int64 {
        Int64((DispatchTime.now().uptimeNanoseconds - started) / 1000)
    }

    /// Stops output: frames still inside the encoder are dropped when they come out.
    func pause() {
        lock.lock()
        paused = true
        generation += 1
        lock.unlock()
    }

    /// Output resumes, starting with a keyframe.
    func resume() {
        lock.lock()
        paused = false
        forceKeyframe = true
        lock.unlock()
    }

    func requestKeyframe() {
        lock.lock()
        forceKeyframe = true
        lock.unlock()
    }

    /// Ends the session without draining it: pending outputs are dropped (they may be blocked on
    /// a full stdout, and draining would wait for them).
    func invalidate() {
        lock.lock()
        let old = session
        session = nil
        generation += 1
        inFlight = 0
        lock.unlock()
        if let old { VTCompressionSessionInvalidate(old) }
    }

    private func makeSession(width: Int32, height: Int32) -> VTCompressionSession? {
        let specification: [CFString: Any] = [
            kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true,
        ]
        var created: VTCompressionSession?
        let status = VTCompressionSessionCreate(
            allocator: kCFAllocatorDefault,
            width: width,
            height: height,
            codecType: kCMVideoCodecType_H264,
            encoderSpecification: specification as CFDictionary,
            imageBufferAttributes: nil,
            compressedDataAllocator: nil,
            outputCallback: nil,
            refcon: nil,
            compressionSessionOut: &created
        )
        guard status == noErr, let session = created else {
            FileHandle.standardError.write(Data("device-helper: VTCompressionSessionCreate \(width)x\(height) failed: \(status)\n".utf8))
            return nil
        }
        let bitRate = min(Encoder.maxBitRate, max(Encoder.minBitRate, Double(width) * Double(height) * Double(Encoder.framesPerSecond) * Encoder.bitsPerPixelFrame))
        let properties: [CFString: Any] = [
            kVTCompressionPropertyKey_RealTime: true,
            kVTCompressionPropertyKey_AllowFrameReordering: false,
            kVTCompressionPropertyKey_ProfileLevel: kVTProfileLevel_H264_High_AutoLevel,
            kVTCompressionPropertyKey_ExpectedFrameRate: Encoder.framesPerSecond,
            kVTCompressionPropertyKey_MaxKeyFrameInterval: Encoder.framesPerSecond * Encoder.keyframeIntervalSeconds,
            kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration: Encoder.keyframeIntervalSeconds,
            kVTCompressionPropertyKey_AverageBitRate: Int(bitRate),
        ]
        for (key, value) in properties {
            let set = VTSessionSetProperty(session, key: key, value: value as CFTypeRef)
            if set != noErr {
                FileHandle.standardError.write(Data("device-helper: encoder property \(key) not set: \(set)\n".utf8))
            }
        }
        VTCompressionSessionPrepareToEncodeFrames(session)
        return session
    }

    /// Encodes the surface's current pixels. Called on the display queue.
    func encode(_ surface: IOSurfaceRef) {
        let w = Int32(IOSurfaceGetWidth(surface))
        let h = Int32(IOSurfaceGetHeight(surface))
        guard w > 0, h > 0 else { return }

        lock.lock()
        if paused || inFlight >= Encoder.maxInFlight {
            lock.unlock()
            return
        }
        var replaced: VTCompressionSession?
        if session == nil || w != width || h != height {
            // A new size is a new session: the old one's outputs (a new generation drops them) no
            // longer count against `inFlight`, and the next `config` describes the new stream.
            replaced = session
            generation += 1
            inFlight = 0
            lastAvcC = nil
            session = makeSession(width: w, height: h)
            width = w
            height = h
            forceKeyframe = true
        }
        if let replaced {
            lock.unlock()
            VTCompressionSessionInvalidate(replaced)
            lock.lock()
        }
        guard let session else {
            lock.unlock()
            return
        }
        let keyframe = forceKeyframe
        forceKeyframe = false
        inFlight += 1
        let frameGeneration = generation
        let dimensions = (width: Int(w), height: Int(h))
        lock.unlock()

        var unmanaged: Unmanaged<CVPixelBuffer>?
        let created = CVPixelBufferCreateWithIOSurface(kCFAllocatorDefault, surface, nil, &unmanaged)
        guard created == kCVReturnSuccess, let pixelBuffer = unmanaged?.takeRetainedValue() else {
            finished(generation: frameGeneration)
            return
        }
        let pts = CMTime(value: nowMicroseconds(), timescale: Encoder.microsecondsPerSecond)
        let frameProperties: CFDictionary? = keyframe ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
        let status = VTCompressionSessionEncodeFrame(
            session,
            imageBuffer: pixelBuffer,
            presentationTimeStamp: pts,
            duration: .invalid,
            frameProperties: frameProperties,
            infoFlagsOut: nil
        ) { [weak self] status, _, sample in
            self?.output(status: status, sample: sample, generation: frameGeneration, dimensions: dimensions)
        }
        if status != noErr {
            FileHandle.standardError.write(Data("device-helper: encode failed: \(status)\n".utf8))
            if keyframe { requestKeyframe() }
            finished(generation: frameGeneration)
        }
    }

    /// A frame of `frameGeneration` left the encoder; frames of an older generation were already
    /// written off when the generation changed.
    private func finished(generation frameGeneration: Int) {
        lock.lock()
        if frameGeneration == generation { inFlight = max(0, inFlight - 1) }
        lock.unlock()
    }

    private func output(status: OSStatus, sample: CMSampleBuffer?, generation frameGeneration: Int, dimensions: (width: Int, height: Int)) {
        defer { finished(generation: frameGeneration) }
        guard status == noErr, let sample, let data = CMSampleBufferGetDataBuffer(sample) else { return }

        var keyframe = true
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]],
           let first = attachments.first, let notSync = first[kCMSampleAttachmentKey_NotSync] as? Bool {
            keyframe = !notSync
        }
        let avcC: Data? = CMSampleBufferGetFormatDescription(sample).flatMap { format in
            (CMFormatDescriptionGetExtension(format, extensionKey: kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms) as? [String: Any])?["avcC"] as? Data
        }

        let length = CMBlockBufferGetDataLength(data)
        var bytes = Data(count: length)
        let copied = bytes.withUnsafeMutableBytes { raw in
            CMBlockBufferCopyDataBytes(data, atOffset: 0, dataLength: length, destination: raw.baseAddress!)
        }
        guard copied == kCMBlockBufferNoErr else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sample)
        let micros = pts.isValid ? UInt64(max(0, CMTimeConvertScale(pts, timescale: Encoder.microsecondsPerSecond, method: .default).value)) : UInt64(nowMicroseconds())

        // Decided under the lock, written outside it: only the current generation's outputs, and
        // only while not paused, reach stdout; `lastAvcC` is touched under the lock only.
        lock.lock()
        let current = !paused && frameGeneration == generation
        let newConfig = current && avcC != nil && avcC != lastAvcC
        if newConfig { lastAvcC = avcC }
        let haveConfig = lastAvcC != nil
        lock.unlock()
        guard current, haveConfig || newConfig else { return }
        if newConfig, let avcC {
            Output.shared.json(["type": "config", "avcC": avcC.base64EncodedString(), "width": dimensions.width, "height": dimensions.height])
        }
        Output.shared.unit(keyframe: keyframe, timestampUs: micros, data: bytes)
    }
}
