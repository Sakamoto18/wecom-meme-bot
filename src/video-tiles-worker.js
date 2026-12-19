import { parentPort } from 'node:worker_threads';
import { Jimp } from 'jimp';

const WIDTH = 480;
const HEIGHT = 270;
const COLUMNS = 3;

async function render(images) {
  const grid = new Jimp({ width: WIDTH * COLUMNS, height: Math.ceil(images.length / COLUMNS) * HEIGHT,
    color: 0x000000ff });
  let jpegOnly = true;
  for (const [index, image] of images.entries()) {
    const picture = await Jimp.read(Buffer.from(image, 'base64'));
    const x = index % COLUMNS * WIDTH;
    const y = Math.floor(index / COLUMNS) * HEIGHT;
    if (picture.mime !== 'image/jpeg') {
      // Keep the original alpha compositing for screenshots with transparency.
      jpegOnly = false;
      picture.contain({ w: WIDTH, h: HEIGHT });
      grid.composite(picture, x, y);
      continue;
    }
    // JPEG is opaque. Match contain's scaling and centring, without resizing
    // a second copy or blending every pixel into the black letterbox.
    picture.scale(Math.min(WIDTH / picture.width, HEIGHT / picture.height));
    const left = x + Math.round((WIDTH - picture.width) / 2);
    const top = y + Math.round((HEIGHT - picture.height) / 2);
    const stride = picture.width * 4;
    for (let row = 0; row < picture.height; row++) {
      picture.bitmap.data.copy(grid.bitmap.data, ((top + row) * grid.width + left) * 4,
        row * stride, (row + 1) * stride);
    }
  }
  if (!jpegOnly) return grid.getBuffer('image/jpeg', { quality: 80 });
  // An all-JPEG grid is already opaque. Use Jimp's same encoder directly
  // to skip getBuffer's final full-size blend onto another background.
  const jpeg = grid.formats.find(format => format.mime === 'image/jpeg');
  return jpeg.encode(grid.bitmap, { quality: 80 });
}

parentPort.on('message', async images => {
  try {
    parentPort.postMessage(await render(images));
  } catch (error) {
    parentPort.postMessage({ error: error.message || '无法处理视频截图' });
  }
});
