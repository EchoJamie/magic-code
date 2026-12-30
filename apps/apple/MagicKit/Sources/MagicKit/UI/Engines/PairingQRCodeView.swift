import CoreImage.CIFilterBuiltins
import SwiftUI

public struct PairingQRCodeView: View {
    private let invite: CompanionInvite?
    private let code: CGImage?
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style

    public init(encoded: String) {
        let data = Data(encoded.utf8)
        invite = try? JSONDecoder().decode(CompanionInvite.self, from: data)
        let filter = CIFilter.qrCodeGenerator()
        filter.message = data
        code = filter.outputImage.flatMap { CIContext().createCGImage($0, from: $0.extent) }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let invite, let code {
                Image(decorative: code, scale: 1).interpolation(.none).resizable()
                    .frame(width: 144, height: 144).padding(10)
                    .background(.white, in: RoundedRectangle(cornerRadius: 12))
                    .frame(maxWidth: .infinity)
                    .accessibilityLabel(lang("设备配对二维码", "Device pairing QR code"))
                VStack(alignment: .leading, spacing: 5) {
                    Text(lang("授权 ID · \(invite.shortDeviceId)", "Grant ID · \(invite.shortDeviceId)"))
                    Text("SPKI SHA-256").foregroundStyle(style.muted)
                    Text(invite.nodeId).foregroundStyle(style.brand).fixedSize(horizontal: false, vertical: true)
                    Text("wss://\(invite.endpoint)").foregroundStyle(style.secondary)
                }
                .font(.system(size: 12, design: .monospaced)).textSelection(.enabled)
                Text(lang("仅向要授权的设备展示。可在设备列表单独吊销该授权。",
                          "Show this code only to the intended device. You can revoke access from the device list."))
                    .foregroundStyle(style.muted).fixedSize(horizontal: false, vertical: true)
            } else {
                Text(lang("无法显示设备配对二维码", "Could not display the pairing QR code")).foregroundStyle(style.danger)
            }
        }
    }
}
