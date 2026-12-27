# DutaCRAFT

Aplikasi Android untuk menjalankan bot Minecraft Java Edition dari HP kamu.

DutaCRAFT bukan produk resmi Minecraft dan tidak berafiliasi dengan Mojang atau Microsoft.

## Fitur

- Sepenuhnya open source dan bebas iklan. Masalah bisa dilaporkan lewat GitHub Issues.
- Mendukung banyak profil bot dalam satu aplikasi.
- Auto Login dan Auto Register untuk server AuthMe, termasuk password yang diatur per bot.
- Terhubung ulang otomatis kalau bot terputus.
- Auto Attack, Auto Fishing, dan Auto Miner dari menu Fitur.
- Mengirim chat dan perintah ke server, dengan log yang bisa dipantau dari aplikasi.

## Tampilan

| Beranda | Tambah bot | Fitur | Pengaturan |
| --- | --- | --- | --- |
| <img src="docs/screenshots/01-beranda.jpg" width="200" alt="Beranda DutaCRAFT"> | <img src="docs/screenshots/02-tambah-bot.jpg" width="200" alt="Formulir tambah bot"> | <img src="docs/screenshots/03-fitur.jpg" width="200" alt="Pengaturan fitur per bot"> | <img src="docs/screenshots/04-pengaturan.jpg" width="200" alt="Pengaturan aplikasi"> |

## Instalasi

Versi terbaru DutaCRAFT diterbitkan di [GitHub Releases](https://github.com/DutaNEW/DutaCRAFT/releases).

### Android

Unduh APK arm64 dari halaman rilis di atas. Sebagian besar HP Android sekarang memakai arm64. APK x86_64 hanya untuk emulator. Dibutuhkan Android 7.0 atau lebih baru.

1. Unduh file APK dari rilis terbaru.
2. Buka file tersebut untuk memasangnya. Karena APK diunduh di luar Play Store, Android mungkin menampilkan peringatan Play Protect. Pilih **Tetap instal** bila file berasal dari halaman rilis ini.
3. Buka aplikasi, tunggu runtime selesai disiapkan, lalu tambah bot dari menu Bot.

Saat ini DutaCRAFT belum tersedia di Play Store.

## Pengembangan

DutaCRAFT adalah aplikasi Android dengan antarmuka WebView, Kotlin foreground service, dan runtime Node.js berbasis Mineflayer yang berjalan lokal di perangkat.

Build APK dilakukan lewat GitHub Actions. Workflow mengunduh runtime Node.js Mobile, memasang dependensi Minecraft, lalu membangun APK split per ABI dan bundle AAB. Kunci penandatangan tidak disimpan di repo. Isi secret penandatangan di pengaturan repo fork kamu sebelum menjalankan workflow. Nama secret yang dibutuhkan sudah tertera langsung di file workflow.

## Kebijakan Privasi

DutaCRAFT tidak mengumpulkan data pengguna.

Data hanya dikirim ke pihak yang diperlukan agar aplikasi berfungsi:

1. Server Minecraft tujuan. Ini termasuk ping server, username, password login atau register yang kamu isi, chat, perintah, dan aktivitas bot.
2. Microsoft, hanya bila kamu memilih login Microsoft untuk memverifikasi akses akun Minecraft kamu.

Saat ini tidak ada analytics, iklan, atau pelacak pihak ketiga.

Profil bot disimpan lokal di HP kamu di folder privat aplikasi, dan field password terenkripsi saat disimpan di perangkat.

## Lisensi

DutaCRAFT dilisensikan di bawah [MIT License](LICENSE). Dependensi di dalam aplikasi tetap memakai lisensi masing-masing.
