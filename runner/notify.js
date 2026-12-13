import { loadConfigFile, notify, parseCommand } from './lib.js';

const { args } = parseCommand([]);
const { path, cfg } = await loadConfigFile(args.config);
if (!cfg.notify_topic) {
  console.error(`notify_topic belum diisi di ${path}`);
  process.exit(1);
}
const ok = await notify(cfg, { title: 'Tes notifikasi', message: typeof args.message === 'string' ? args.message : 'Notifikasi runner penelitian berhasil diterima.', tags: ['bell'], priority: 3 });
console.log(ok ? 'Notifikasi terkirim.' : 'Notifikasi gagal dikirim. Periksa koneksi internet dan notify_topic.');
process.exit(ok ? 0 : 1);
