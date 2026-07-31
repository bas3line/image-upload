import Foundation

enum DroppedFileLoader {
    static func decode(_ item: NSSecureCoding?) -> URL? {
        if let url = item as? URL {
            return url
        }
        if let data = item as? Data {
            return URL(dataRepresentation: data, relativeTo: nil)
        }
        if let value = item as? String {
            return URL(string: value)
        }
        return nil
    }
}
