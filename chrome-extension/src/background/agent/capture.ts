export type CaptureBox = { left: number; top: number; right: number; bottom: number };

export function requestsCapture(goal: string): boolean {
  return /截圖|截图|截屏|擷取畫面|截取|螢幕快照|screen\s*shot|screen\s*cap|capture (?:the |this |an? )?(?:image|region|area|chart|picture)/i.test(
    goal,
  );
}

export function cropBounds(box: CaptureBox, width: number, height: number) {
  const { left, top, right, bottom } = box;
  if (
    ![left, top, right, bottom].every(edge => Number.isFinite(edge) && edge >= 0 && edge <= 1) ||
    right <= left ||
    bottom <= top ||
    width <= 0 ||
    height <= 0
  )
    throw new Error('Invalid screenshot region');
  const startX = Math.floor(left * width);
  const startY = Math.floor(top * height);
  return {
    startX,
    startY,
    cropWidth: Math.ceil(right * width) - startX,
    cropHeight: Math.ceil(bottom * height) - startY,
  };
}

export async function cropScreenshot(frame: string, box: CaptureBox) {
  const raw = frame.replace(/^data:image\/jpeg;base64,/, '');
  const bytes = Uint8Array.from(atob(raw), character => character.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  try {
    const { startX, startY, cropWidth, cropHeight } = cropBounds(box, bitmap.width, bitmap.height);
    const canvas = new OffscreenCanvas(cropWidth, cropHeight);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image cropping is unavailable');
    context.drawImage(bitmap, startX, startY, cropWidth, cropHeight, 0, 0, cropWidth, cropHeight);
    const png = await canvas.convertToBlob({ type: 'image/png' });
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(png);
    });
    return { dataUrl, width: cropWidth, height: cropHeight };
  } finally {
    bitmap.close();
  }
}
