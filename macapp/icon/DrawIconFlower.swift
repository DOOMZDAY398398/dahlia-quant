// Dahlia Quant 图标绘制（纯 CoreGraphics 矢量，输出 1024×1024 PNG）
// 用法: swift DrawIcon.swift <out.png> [size]
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
let outPath = args.count > 1 ? args[1] : "icon_1024.png"
let S = CGFloat(args.count > 2 ? Double(args[2])! : 1024)
let k = S / 1024

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255,
            green: CGFloat((hex >> 8) & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255, alpha: a)
}

let cs = CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: Int(S), height: Int(S), bitsPerComponent: 8, bytesPerRow: 0,
                    space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.setShouldAntialias(true)
ctx.interpolationQuality = .high

// ---- macOS 圆角方形底板（Big Sur 模板：824 内容区，居中，圆角 ~185）----
let plate = CGRect(x: 100 * k, y: 100 * k, width: 824 * k, height: 824 * k)
let platePath = CGPath(roundedRect: plate, cornerWidth: 185 * k, cornerHeight: 185 * k, transform: nil)

// 投影
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -10 * k), blur: 28 * k, color: rgb(0x000000, 0.45))
ctx.addPath(platePath); ctx.setFillColor(rgb(0x0B0E17)); ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(platePath); ctx.clip()
// 墨黑渐变底
let bg = CGGradient(colorsSpace: cs, colors: [rgb(0x1A1F33), rgb(0x0A0D16)] as CFArray, locations: [0, 1])!
ctx.drawLinearGradient(bg, start: CGPoint(x: 0, y: plate.maxY), end: CGPoint(x: 0, y: plate.minY), options: [])

// 微弱 K 线网格（量化暗示）
ctx.setStrokeColor(rgb(0xFFFFFF, 0.045)); ctx.setLineWidth(2 * k)
for i in 1..<8 {
    let y = plate.minY + CGFloat(i) * plate.height / 8
    ctx.move(to: CGPoint(x: plate.minX, y: y)); ctx.addLine(to: CGPoint(x: plate.maxX, y: y))
}
ctx.strokePath()

// 花后方的柔光
let center = CGPoint(x: 512 * k, y: 560 * k)
let fs: CGFloat = 0.84 // 花朵缩放
let glow = CGGradient(colorsSpace: cs, colors: [rgb(0xFF4D7E, 0.42), rgb(0xFF4D7E, 0)] as CFArray, locations: [0, 1])!
ctx.drawRadialGradient(glow, startCenter: center, startRadius: 0, endCenter: center, endRadius: 400 * k, options: [])

// 底部上升走势线（青绿 → 金）
let trend: [CGPoint] = [(150, 215), (260, 262), (350, 228), (450, 300), (560, 272), (680, 352), (780, 330), (836, 366)]
    .map { CGPoint(x: CGFloat($0.0) * k, y: CGFloat($0.1) * k) }
let trendPath = CGMutablePath(); trendPath.addLines(between: trend)
ctx.saveGState()
ctx.addPath(trendPath); ctx.setLineWidth(14 * k); ctx.setLineCap(.round); ctx.setLineJoin(.round)
ctx.replacePathWithStrokedPath(); ctx.clip()
let tg = CGGradient(colorsSpace: cs, colors: [rgb(0x2DD4BF, 0.25), rgb(0xFFC56B, 0.95)] as CFArray, locations: [0, 1])!
ctx.drawLinearGradient(tg, start: CGPoint(x: 150 * k, y: 0), end: CGPoint(x: 836 * k, y: 0), options: [])
ctx.restoreGState()
ctx.restoreGState()
// 走势线终点亮点
ctx.setFillColor(rgb(0xFFD58A)); ctx.addEllipse(in: CGRect(x: 836 * k - 14 * k, y: 366 * k - 14 * k, width: 28 * k, height: 28 * k)); ctx.fillPath()

// ---- 大丽花（Dahlia）：三层尖瓣 ----
func petal(length L: CGFloat, width W: CGFloat, base r0: CGFloat) -> CGPath {
    let p = CGMutablePath()
    p.move(to: CGPoint(x: 0, y: r0))
    p.addCurve(to: CGPoint(x: 0, y: L), control1: CGPoint(x: W, y: r0 + (L - r0) * 0.35),
               control2: CGPoint(x: W * 0.55, y: L * 0.92))
    p.addCurve(to: CGPoint(x: 0, y: r0), control1: CGPoint(x: -W * 0.55, y: L * 0.92),
               control2: CGPoint(x: -W, y: r0 + (L - r0) * 0.35))
    p.closeSubpath()
    return p
}

struct Ring { let n: Int; let L: CGFloat; let W: CGFloat; let off: CGFloat; let inner: UInt32; let outer: UInt32 }
let rings = [
    Ring(n: 16, L: 300, W: 62, off: 0,      inner: 0xB0174F, outer: 0xFF5C8A),
    Ring(n: 13, L: 228, W: 56, off: 0.5,    inner: 0xD62A62, outer: 0xFF7A8F),
    Ring(n: 10, L: 160, W: 48, off: 0.25,   inner: 0xF0476F, outer: 0xFF9E86),
    Ring(n: 7,  L: 98,  W: 38, off: 0.6,    inner: 0xFF7A7A, outer: 0xFFC08A),
]

for ring in rings {
    for i in 0..<ring.n {
        let angle = (CGFloat(i) + ring.off) / CGFloat(ring.n) * 2 * .pi
        ctx.saveGState()
        ctx.translateBy(x: center.x, y: center.y)
        ctx.rotate(by: angle)
        ctx.scaleBy(x: k * fs, y: k * fs)
        let path = petal(length: ring.L, width: ring.W, base: 10)
        // 瓣阴影，制造层次
        ctx.setShadow(offset: .zero, blur: 14, color: rgb(0x2A0414, 0.55))
        ctx.addPath(path); ctx.setFillColor(rgb(ring.inner)); ctx.fillPath()
        ctx.setShadow(offset: .zero, blur: 0, color: nil)
        // 径向渐变上色
        ctx.addPath(path); ctx.clip()
        let g = CGGradient(colorsSpace: cs, colors: [rgb(ring.inner), rgb(ring.outer)] as CFArray, locations: [0.1, 1])!
        ctx.drawLinearGradient(g, start: CGPoint(x: 0, y: 10), end: CGPoint(x: 0, y: ring.L), options: [])
        // 中脉高光
        ctx.setStrokeColor(rgb(0xFFFFFF, 0.13)); ctx.setLineWidth(3)
        ctx.move(to: CGPoint(x: 0, y: ring.L * 0.25)); ctx.addLine(to: CGPoint(x: 0, y: ring.L * 0.86)); ctx.strokePath()
        ctx.restoreGState()
    }
}

// 花心
let coreR = 44 * k * fs
let cg = CGGradient(colorsSpace: cs, colors: [rgb(0xFFF1C2), rgb(0xFFB547), rgb(0xE07A1F)] as CFArray, locations: [0, 0.55, 1])!
ctx.saveGState()
ctx.addEllipse(in: CGRect(x: center.x - coreR, y: center.y - coreR, width: coreR * 2, height: coreR * 2)); ctx.clip()
ctx.drawRadialGradient(cg, startCenter: CGPoint(x: center.x - 12 * k, y: center.y + 12 * k), startRadius: 0,
                       endCenter: center, endRadius: coreR, options: [])
ctx.restoreGState()

// 底板内描边
ctx.addPath(platePath); ctx.setStrokeColor(rgb(0xFFFFFF, 0.08)); ctx.setLineWidth(3 * k); ctx.strokePath()

let img = ctx.makeImage()!
let url = URL(fileURLWithPath: outPath) as CFURL
let dest = CGImageDestinationCreateWithURL(url, UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(dest, img, nil)
CGImageDestinationFinalize(dest)
print("wrote \(outPath)")
