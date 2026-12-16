// Dahlia Quant 图标：达莉娅头像（抠白底、缩小）+ 股市 K 线背景
// 用法: swift DrawIcon.swift <out.png> [avatar.jpg]
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
let outPath = args.count > 1 ? args[1] : "icon_1024.png"
let avatarPath = (args.count > 2 && args[1] != "--badge") ? args[2] : URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("avatar.jpg").path
let S: CGFloat = 1024

func rgb(_ hex: UInt32, _ a: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255, alpha: a)
}
let cs = CGColorSpace(name: CGColorSpace.sRGB)!

// ---------- 1. 头像抠图：从边缘泛洪去掉纯白背景 ----------
func cutoutAvatar(_ path: String) -> CGImage {
    let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil)!
    let img = CGImageSourceCreateImageAtIndex(src, 0, nil)!
    let w = img.width, h = img.height
    var px = [UInt8](repeating: 0, count: w * h * 4)
    let c = CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs,
                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    c.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))

    func isBg(_ i: Int) -> Bool {
        let r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2]
        let mn = min(r, g, b), mx = max(r, g, b)
        return mn >= 238 && mx - mn <= 12   // 纯白/近白，排除米色皮肤
    }
    // 近白像素做连通域：碰到图片边缘的、或面积较大的（被头发包住的白缝）才算背景；
    // 脸上零星的高光噪点面积很小，保留。
    var bg = [Bool](repeating: false, count: w * h)
    var seen = [Bool](repeating: false, count: w * h)
    for start in 0..<(w * h) where !seen[start] && isBg(start) {
        var comp: [Int] = [], stack = [start], touchesEdge = false
        seen[start] = true
        while let i = stack.popLast() {
            comp.append(i)
            let x = i % w, y = i / w
            if x == 0 || y == 0 || x == w - 1 || y == h - 1 { touchesEdge = true }
            for n in [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]
            where n >= 0 && !seen[n] && isBg(n) { seen[n] = true; stack.append(n) }
        }
        if touchesEdge || comp.count >= 60 { for i in comp { bg[i] = true } }
    }
    // 去背 + 边缘去白边：距背景 ≤2px 的像素视为「颜色×a + 白×(1-a)」的混合，反解出 a 与预乘颜色
    var near = [Bool](repeating: false, count: w * h)
    for i in 0..<(w * h) where bg[i] {
        let x = i % w, y = i / w
        for dy in -2...2 { for dx in -2...2 {
            let nx = x + dx, ny = y + dy
            if nx >= 0 && nx < w && ny >= 0 && ny < h { near[ny * w + nx] = true }
        } }
    }
    for i in 0..<(w * h) {
        if bg[i] { for k in 0..<4 { px[i*4+k] = 0 }; continue }
        guard near[i] else { continue }
        let mn = CGFloat(min(px[i*4], px[i*4+1], px[i*4+2]))
        let a = max(0, min(1, (255 - mn) / 200))
        for k in 0..<3 { px[i*4+k] = UInt8(max(0, min(255 * a, CGFloat(px[i*4+k]) - (1 - a) * 255))) }
        px[i*4+3] = UInt8(255 * a)
    }
    return c.makeImage()!
}


let avatar = cutoutAvatar(avatarPath)

/// 头像圆章：品红渐变描边 + 外发光 + 深色半透明底 + 抠图头像
func drawBadge(_ ctx: CGContext, center ac: CGPoint, R: CGFloat, ring: CGFloat, glow: Bool = true) {
    let circle = CGRect(x: ac.x - R, y: ac.y - R, width: R * 2, height: R * 2)
    let outer = circle.insetBy(dx: -ring, dy: -ring)
    ctx.saveGState()
    if glow { ctx.setShadow(offset: CGSize(width: 0, height: -R * 0.03), blur: R * 0.18, color: rgb(0xFF4D7E, 0.6)) }
    ctx.addEllipse(in: outer); ctx.setFillColor(rgb(0xE0306A)); ctx.fillPath()
    ctx.restoreGState()
    ctx.saveGState()
    ctx.addEllipse(in: outer); ctx.clip()
    ctx.drawLinearGradient(CGGradient(colorsSpace: cs, colors: [rgb(0xFFA26B), rgb(0xFF6F7D), rgb(0xE0306A)] as CFArray, locations: [0, 0.5, 1])!,
                           start: CGPoint(x: outer.minX, y: outer.maxY), end: CGPoint(x: outer.maxX, y: outer.minY), options: [])
    ctx.restoreGState()
    ctx.saveGState()
    ctx.addEllipse(in: circle); ctx.clip()
    ctx.setFillColor(rgb(0x161A2A)); ctx.fill(circle)
    ctx.drawRadialGradient(CGGradient(colorsSpace: cs, colors: [rgb(0xFFE3EA, 0.22), rgb(0xFFE3EA, 0)] as CFArray, locations: [0, 1])!,
                           startCenter: CGPoint(x: ac.x, y: ac.y + R * 0.15), startRadius: 0, endCenter: ac, endRadius: R, options: [])
    ctx.draw(avatar, in: circle.insetBy(dx: -R * 0.02, dy: -R * 0.02))
    ctx.restoreGState()
}

func writePNG(_ img: CGImage, _ path: String) {
    let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, img, nil); CGImageDestinationFinalize(dest)
}

// 仅输出头像圆章（给看板页面 Logo 用）：swift DrawIcon.swift --badge out.png
if args.count > 2 && args[1] == "--badge" {
    let n = 128
    let bc = CGContext(data: nil, width: n, height: n, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                       bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
    bc.interpolationQuality = .high
    drawBadge(bc, center: CGPoint(x: 64, y: 64), R: 58, ring: 5, glow: false)
    writePNG(bc.makeImage()!, args[2]); print("wrote \(args[2])"); exit(0)
}

// ---------- 2. 画布 ----------
let ctx = CGContext(data: nil, width: Int(S), height: Int(S), bitsPerComponent: 8, bytesPerRow: 0,
                    space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.interpolationQuality = .high

let plate = CGRect(x: 100, y: 100, width: 824, height: 824)
let platePath = CGPath(roundedRect: plate, cornerWidth: 185, cornerHeight: 185, transform: nil)

ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 28, color: rgb(0x000000, 0.45))
ctx.addPath(platePath); ctx.setFillColor(rgb(0x0B0E17)); ctx.fillPath()
ctx.restoreGState()

ctx.saveGState()
ctx.addPath(platePath); ctx.clip()

// 墨黑底 + 品红暗光
ctx.drawLinearGradient(CGGradient(colorsSpace: cs, colors: [rgb(0x1B2036), rgb(0x090C14)] as CFArray, locations: [0, 1])!,
                       start: CGPoint(x: 0, y: plate.maxY), end: CGPoint(x: 0, y: plate.minY), options: [])
let glowC = CGPoint(x: 512, y: 530)
ctx.drawRadialGradient(CGGradient(colorsSpace: cs, colors: [rgb(0xFF4D7E, 0.28), rgb(0xFF4D7E, 0)] as CFArray, locations: [0, 1])!,
                       startCenter: glowC, startRadius: 0, endCenter: glowC, endRadius: 460, options: [])

// 网格
ctx.setStrokeColor(rgb(0xFFFFFF, 0.05)); ctx.setLineWidth(2)
for i in 1..<8 {
    let y = plate.minY + CGFloat(i) * plate.height / 8
    ctx.move(to: CGPoint(x: plate.minX, y: y)); ctx.addLine(to: CGPoint(x: plate.maxX, y: y))
    let x = plate.minX + CGFloat(i) * plate.width / 8
    ctx.move(to: CGPoint(x: x, y: plate.minY)); ctx.addLine(to: CGPoint(x: x, y: plate.maxY))
}
ctx.strokePath()

// K 线（A 股配色：红涨绿跌），确定性随机游走，整体上行
struct Candle { let o, c, h, l: CGFloat }
var seed: UInt64 = 20261128
func rnd() -> CGFloat { seed = seed &* 6364136223846793005 &+ 1442695040888963407; return CGFloat((seed >> 33) % 10000) / 10000 }
var candles: [Candle] = []
var last: CGFloat = 230
for i in 0..<10 {
    let drift: CGFloat = 34 + 12 * sin(CGFloat(i) * 1.1)
    let move = (rnd() - 0.34) * 95 + drift * 0.5
    let o = last, c = last + move
    candles.append(Candle(o: o, c: c, h: max(o, c) + rnd() * 42 + 12, l: min(o, c) - rnd() * 42 - 12))
    last = c
}
let lo = candles.map(\.l).min()!, hi = candles.map(\.h).max()!
func mapY(_ v: CGFloat) -> CGFloat { 145 + (v - lo) / (hi - lo) * 730 }
let step = plate.width / CGFloat(candles.count)
var closes: [CGPoint] = []
for (i, cd) in candles.enumerated() {
    let x = plate.minX + step * (CGFloat(i) + 0.5)
    let up = cd.c >= cd.o
    let col = up ? rgb(0xFF4D5E, 1.0) : rgb(0x22C58B, 1.0)
    ctx.setStrokeColor(col); ctx.setFillColor(col); ctx.setLineWidth(11); ctx.setLineCap(.round)
    ctx.move(to: CGPoint(x: x, y: mapY(cd.l))); ctx.addLine(to: CGPoint(x: x, y: mapY(cd.h))); ctx.strokePath()
    let top = mapY(max(cd.o, cd.c)), bot = mapY(min(cd.o, cd.c))
    ctx.fill(CGRect(x: x - step * 0.34, y: bot, width: step * 0.68, height: max(16, top - bot)))
    closes.append(CGPoint(x: x, y: mapY(cd.c)))
}
// 均线（金色，加粗带微光）
let ma = CGMutablePath()
for i in closes.indices {
    let win = closes[max(0, i - 2)...i]
    let p = CGPoint(x: closes[i].x, y: win.map(\.y).reduce(0, +) / CGFloat(win.count))
    i == 0 ? ma.move(to: p) : ma.addLine(to: p)
}
ctx.saveGState()
ctx.setShadow(offset: .zero, blur: 18, color: rgb(0xFFC56B, 0.65))
ctx.addPath(ma); ctx.setStrokeColor(rgb(0xFFD685, 1.0)); ctx.setLineWidth(18); ctx.setLineJoin(.round); ctx.setLineCap(.round); ctx.strokePath()
ctx.restoreGState()
// 轻微暗角，保留边缘 K 线清晰度
ctx.drawRadialGradient(CGGradient(colorsSpace: cs, colors: [rgb(0x0B0E17, 0), rgb(0x0B0E17, 0.24)] as CFArray, locations: [0.65, 1])!,
                       startCenter: CGPoint(x: 512, y: 512), startRadius: 0, endCenter: CGPoint(x: 512, y: 512), endRadius: 620, options: [])

// ---------- 3. 头像圆章：居中放大 1.2 倍 ----------
drawBadge(ctx, center: CGPoint(x: 512, y: 530), R: 282, ring: 14)

ctx.restoreGState()
ctx.addPath(platePath); ctx.setStrokeColor(rgb(0xFFFFFF, 0.08)); ctx.setLineWidth(3); ctx.strokePath()

writePNG(ctx.makeImage()!, outPath)
print("wrote \(outPath)")
