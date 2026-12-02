export const POLL_IMAGE_BUCKET = 'dashboard-poll-images';
export const POLL_IMAGE_ACCEPT = 'image/jpeg,image/png,image/webp';

const MAX_INPUT_BYTES = 12 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 512 * 1024;
const MAX_DIMENSION = 1600;

export async function prepareDashboardPollImage(file: File): Promise<Blob> {
  if (!POLL_IMAGE_ACCEPT.split(',').includes(file.type)) {
    throw new Error('JPG, PNG, WebP 사진만 첨부할 수 있습니다.');
  }
  if (file.size > MAX_INPUT_BYTES) throw new Error('12MB 이하 사진을 선택해 주세요.');

  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) throw new Error('사진을 열 수 없습니다. 다른 파일을 선택해 주세요.');

  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('이 브라우저에서 사진을 처리할 수 없습니다.');

    const scale = Math.min(1, MAX_DIMENSION / Math.max(bitmap.width, bitmap.height));
    for (const [resize, quality] of [[1, 0.86], [1, 0.68], [0.75, 0.75]]) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale * resize));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale * resize));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const image = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
      if (image?.type === 'image/webp' && image.size <= MAX_UPLOAD_BYTES) return image;
    }
    throw new Error('사진 크기를 줄이지 못했습니다. 더 작은 사진을 선택해 주세요.');
  } finally {
    bitmap.close();
  }
}
