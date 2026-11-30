import Foundation

enum ZipArchive {
    struct Entry: Sendable {
        var name: String
        var bytes: Data
    }

    private struct EntryCandidate: Sendable {
        var name: String
        var url: URL
    }

    static func archiveDirectory(_ directory: URL) throws -> Data {
        try archive(entries: entries(in: directory))
    }

    static func entries(in directory: URL) throws -> [Entry] {
        guard FileManager.default.fileExists(atPath: directory.path) else {
            throw SumiError.io("Build output directory \(directory.path) does not exist.")
        }
        let rootPath = directory.standardizedFileURL.path
        guard let enumerator = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: [.isRegularFileKey], options: []) else {
            throw SumiError.io("Could not read build output directory \(directory.path).")
        }
        var candidates: [EntryCandidate] = []
        for case let file as URL in enumerator {
            let values = try file.resourceValues(forKeys: [.isRegularFileKey])
            guard values.isRegularFile == true else { continue }
            let path = file.standardizedFileURL.path
            let relative = path.hasPrefix(rootPath) ? String(path.dropFirst(rootPath.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/")) : file.lastPathComponent
            guard !relative.isEmpty else { continue }
            candidates.append(EntryCandidate(name: relative.replacingOccurrences(of: "\\", with: "/"), url: file))
        }
        let entries = try BuildConcurrency.map(candidates) { candidate in
            Entry(name: candidate.name, bytes: try Data(contentsOf: candidate.url))
        }
        return entries.sorted { $0.name < $1.name }
    }

    static func archive(entries: [Entry]) throws -> Data {
        guard !entries.isEmpty else {
            throw SumiError.io("Build output directory does not contain any files to deploy.")
        }

        let prepared = try BuildConcurrency.map(entries) { entry -> PreparedEntry in
            let name = Data(entry.name.utf8)
            try validateSize(name.count, label: "ZIP file name")
            try validateSize(entry.bytes.count, label: entry.name)
            return PreparedEntry(
                name: name,
                bytes: entry.bytes,
                crc: CRC32.checksum(entry.bytes),
                flags: entry.name.allSatisfy(\.isASCII) ? 0 : 0x800
            )
        }

        let centralDirectorySize = prepared.reduce(0) { $0 + 46 + $1.name.count }
        let localEntriesSize = prepared.reduce(0) { $0 + 30 + $1.name.count + $1.bytes.count }
        var output = Data(capacity: localEntriesSize + centralDirectorySize + 22)
        var centralDirectory = Data(capacity: centralDirectorySize)

        for entry in prepared {
            let offset = output.count
            try validateSize(offset, label: "ZIP offset")

            output.appendUInt32(0x04034b50)
            output.appendUInt16(20)
            output.appendUInt16(entry.flags)
            output.appendUInt16(0)
            output.appendUInt16(0)
            output.appendUInt16(0)
            output.appendUInt32(entry.crc)
            output.appendUInt32(UInt32(entry.bytes.count))
            output.appendUInt32(UInt32(entry.bytes.count))
            output.appendUInt16(UInt16(entry.name.count))
            output.appendUInt16(0)
            output.append(entry.name)
            output.append(entry.bytes)

            centralDirectory.appendUInt32(0x02014b50)
            centralDirectory.appendUInt16(unixVersionMadeBy)
            centralDirectory.appendUInt16(20)
            centralDirectory.appendUInt16(entry.flags)
            centralDirectory.appendUInt16(0)
            centralDirectory.appendUInt16(0)
            centralDirectory.appendUInt16(0)
            centralDirectory.appendUInt32(entry.crc)
            centralDirectory.appendUInt32(UInt32(entry.bytes.count))
            centralDirectory.appendUInt32(UInt32(entry.bytes.count))
            centralDirectory.appendUInt16(UInt16(entry.name.count))
            centralDirectory.appendUInt16(0)
            centralDirectory.appendUInt16(0)
            centralDirectory.appendUInt16(0)
            centralDirectory.appendUInt16(0)
            centralDirectory.appendUInt32(unixRegularFileAttributes)
            centralDirectory.appendUInt32(UInt32(offset))
            centralDirectory.append(entry.name)
        }

        let centralDirectoryOffset = output.count
        try validateSize(centralDirectoryOffset, label: "ZIP central directory offset")
        try validateSize(centralDirectory.count, label: "ZIP central directory")
        try validateEntryCount(prepared.count)
        output.append(centralDirectory)
        output.appendUInt32(0x06054b50)
        output.appendUInt16(0)
        output.appendUInt16(0)
        output.appendUInt16(UInt16(prepared.count))
        output.appendUInt16(UInt16(prepared.count))
        output.appendUInt32(UInt32(centralDirectory.count))
        output.appendUInt32(UInt32(centralDirectoryOffset))
        output.appendUInt16(0)
        return output
    }

    private struct PreparedEntry: Sendable {
        var name: Data
        var bytes: Data
        var crc: UInt32
        var flags: UInt16
    }

    /// Unix host byte so extractors treat names as raw UTF-8 instead of CP437.
    private static let unixVersionMadeBy: UInt16 = (3 << 8) | 20
    /// Regular file with 0644 permissions in the upper external-attribute bits.
    private static let unixRegularFileAttributes: UInt32 = UInt32(0o100644) << 16

    private static func validateSize(_ value: Int, label: String) throws {
        if value > Int(UInt32.max) {
            throw SumiError.io("\(label) is too large for ZIP deployment.")
        }
    }

    private static func validateEntryCount(_ count: Int) throws {
        if count > Int(UInt16.max) {
            throw SumiError.io("ZIP deployment supports at most \(UInt16.max) files.")
        }
    }
}

private enum CRC32 {
    static func checksum(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0xffffffff
        data.withUnsafeBytes { rawBuffer in
            let bytes = rawBuffer.bindMemory(to: UInt8.self)
            table.withUnsafeBufferPointer { tablePtr in
                for byte in bytes {
                    let index = Int((crc ^ UInt32(byte)) & 0xff)
                    crc = tablePtr[index] ^ (crc >> 8)
                }
            }
        }
        return crc ^ 0xffffffff
    }

    private static let table: [UInt32] = (0..<256).map { value in
        var crc = UInt32(value)
        for _ in 0..<8 {
            if crc & 1 == 1 {
                crc = 0xedb88320 ^ (crc >> 1)
            } else {
                crc >>= 1
            }
        }
        return crc
    }
}

private extension Data {
    mutating func appendUInt16(_ value: UInt16) {
        append(UInt8(value & 0xff))
        append(UInt8((value >> 8) & 0xff))
    }

    mutating func appendUInt32(_ value: UInt32) {
        append(UInt8(value & 0xff))
        append(UInt8((value >> 8) & 0xff))
        append(UInt8((value >> 16) & 0xff))
        append(UInt8((value >> 24) & 0xff))
    }
}
