import Foundation

struct HTTPMultipartForm {
    var boundary: String
    private var segments: [Data] = []
    private static let crlf = Data("\r\n".utf8)

    init(boundary: String = "SumiBoundary\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))") {
        self.boundary = boundary
    }

    mutating func addField(name: String, value: String, contentType: String? = nil) {
        addField(name: name, data: Data(value.utf8), contentType: contentType)
    }

    mutating func addField(name: String, data: Data, contentType: String? = nil) {
        var header = "--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n"
        if let contentType {
            header += "Content-Type: \(contentType)\r\n"
        }
        header += "\r\n"
        segments.append(Data(header.utf8))
        segments.append(data)
        segments.append(Self.crlf)
    }

    mutating func addFile(name: String, filename: String, mimeType: String, bytes: Data) {
        let header = "--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"; filename=\"\(filename)\"\r\nContent-Type: \(mimeType)\r\n\r\n"
        segments.append(Data(header.utf8))
        segments.append(bytes)
        segments.append(Self.crlf)
    }

    func body() -> Data {
        let closing = Data("--\(boundary)--\r\n".utf8)
        let totalCount = segments.reduce(closing.count) { $0 + $1.count }
        var result = Data(capacity: totalCount)
        for segment in segments {
            result.append(segment)
        }
        result.append(closing)
        return result
    }
}
