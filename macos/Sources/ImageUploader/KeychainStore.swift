import Foundation
import Security

enum KeychainStore {
    private static let service = "com.yshubham.image-uploader"
    private static let account = "upload-token"

    static func uploadToken() throws -> String {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecReturnData as String: true,
        ]

        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess else {
            if status == errSecItemNotFound {
                throw UploadError.configuration("The upload credential is missing from Keychain. Run the install script again.")
            }
            throw UploadError.configuration("Keychain returned error \(status).")
        }
        guard let data = result as? Data, let token = String(data: data, encoding: .utf8), !token.isEmpty else {
            throw UploadError.configuration("The upload credential in Keychain is invalid.")
        }
        return token
    }

    static func generateUploadToken() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw UploadError.configuration("Could not generate an upload credential.")
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    static func storeUploadToken(_ token: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let value = Data(token.utf8)
        let updateStatus = SecItemUpdate(
            query as CFDictionary,
            [kSecValueData as String: value] as CFDictionary
        )
        if updateStatus == errSecSuccess { return }
        guard updateStatus == errSecItemNotFound else {
            throw UploadError.configuration("Keychain returned error \(updateStatus) while updating the credential.")
        }

        var item = query
        item[kSecValueData as String] = value
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        let addStatus = SecItemAdd(item as CFDictionary, nil)
        guard addStatus == errSecSuccess else {
            throw UploadError.configuration("Keychain returned error \(addStatus) while storing the credential.")
        }
    }
}
