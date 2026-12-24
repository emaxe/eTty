/**
 * Move a window to an absolute DIP position while preserving its size.
 *
 * On Windows at fractional DPI Electron's setPosition() recomputes and inflates
 * the window bounds by 1-2 DIP on every call. Use setBounds() with the size
 * captured at drag start and compensate Chromium's DIP rounding feedback.
 */
export function moveWindow(win, { x, y, width, height }, platform = process.platform) {
  if (!win || win.isDestroyed?.()) return
  const targetX = Math.round(x)
  const targetY = Math.round(y)
  if (platform !== 'win32' || win.isMaximized() || win.isFullScreen()) {
    win.setPosition(targetX, targetY)
    return
  }
  const bounds = win.getBounds()
  const targetWidth = Number.isSafeInteger(width) && width > 0 ? width : bounds.width
  const targetHeight = Number.isSafeInteger(height) && height > 0 ? height : bounds.height
  let requestWidth = targetWidth
  let requestHeight = targetHeight
  let best = null
  const seen = new Set()
  for (let attempt = 0; attempt < 4; attempt++) {
    win.setBounds({ x: targetX, y: targetY, width: requestWidth, height: requestHeight })
    const actual = win.getBounds()
    const errorWidth = targetWidth - actual.width
    const errorHeight = targetHeight - actual.height
    const maxError = Math.max(Math.abs(errorWidth), Math.abs(errorHeight))
    const totalError = Math.abs(errorWidth) + Math.abs(errorHeight)
    const score = maxError * 100 + totalError * 10
    if (!best || score < best.score) best = { width: requestWidth, height: requestHeight, score }
    if (errorWidth === 0 && errorHeight === 0) break
    const key = requestWidth + 'x' + requestHeight
    if (seen.has(key)) break
    seen.add(key)
    requestWidth += errorWidth
    requestHeight += errorHeight
    if (Math.abs(requestWidth - targetWidth) > 8 || Math.abs(requestHeight - targetHeight) > 8) break
  }
  if (best && (requestWidth !== best.width || requestHeight !== best.height)) {
    win.setBounds({ x: targetX, y: targetY, width: best.width, height: best.height })
  }
}
