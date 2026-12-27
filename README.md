# DutaCRAFT

DutaCRAFT adalah aplikasi Android kecil untuk menjalankan bot Minecraft Java Edition dari HP. Runtime Node.js dan Mineflayer sudah masuk ke dalam APK, jadi tidak perlu PC yang menyala dan tidak perlu install Node.js dulu.

Project ini lahir dari kebutuhan praktis: bot AFK di server sendiri waktu PC mati. Sekarang bisa dipakai untuk itu, atau untuk beberapa bot sekaligus di server yang memang mengizinkan bot.

Repo ini berisi source code dan APK rilis. Kalau cuma mau pakai aplikasinya, tidak perlu clone repo. Langsung ke halaman [Releases](https://github.com/DutaNEW/DutaCRAFT/releases/latest).

## Download dan install

Unduh APK **arm64** dari rilis terbaru. Hampir semua HP Android sekarang arm64. File x86_64 hanya untuk emulator komputer, jadi jangan dipakai di HP.

Setelah APK terunduh:

1. Izinkan instalasi dari browser atau file manager yang kamu pakai, kalau Android memintanya.
2. Karena APK datang dari luar Play Store, Play Protect biasanya memberi peringatan bahwa developer belum dikenal. Kalau file-nya memang dari halaman rilis ini, pilih **Tetap instal**.
3. Buka aplikasinya dan tunggu sampai runtime selesai extracted pertama kali. Proses pertama ini bisa agak lama di HP pelan.
4. Tambah bot lewat menu Bot, isi username, alamat server, dan port. Isi password login/register kalau server memakai AuthMe atau plugin login sejenis.

Kalau sebelumnya kamu memakai build dari repo sebelum rilis v0.4.0, uninstall build lama itu satu kali dulu. Tanda tangannya sudah diganti dan tidak bisa menimpa build lama.

Tidak ada akun DutaCRAFT. Tidak ada server di tengah yang menerima data kamu. Semua profil bot tinggal di HP.

## Fitur di rilis ini

- Multi-bot. Bisa simpan banyak profil, connect/disconnect per bot, atau semua bot sekaligus.
- Auto Login dan Auto Register untuk server AuthMe. Password bisa diatur per bot atau global, format perintahnya bisa diganti.
- Reconnect otomatis setelah koneksi putus, dengan jeda antar percobaan yang bisa diatur.
- Auto Attack untuk mob farm. Target mob dan senjata bisa dipilih, senjata terbaik di inventori dipilih otomatis.
- Auto Fishing versi vanilla. Lempar, tunggu ikan, lalu tarik.
- Auto Miner. Bot berdiri diam dan menggali lurus ke depan setinggi mata sampai 5 blok. Jenis bloknya bebas, bot memilih pickaxe terbaik yang tersedia, lalu berhenti kalau tidak ada pickaxe atau inventori penuh.
- Log dan chat bisa dipantau dari aplikasi. Riwayat chat terakhir per bot ikut disimpan di memori aplikasi.

Auto Buy, Auto Storage, dan Macro memang sudah ada engine-nya di source, tapi **belum ditampilkan di UI rilis ini**. Jadi jangan heran kalau menu itu tidak muncul sekarang.

## Hal yang perlu diketahui

Minecraft yang didukung adalah Java Edition. Bedrock tidak jalan di sini.

Bot bisa terputus kalau HP dikunci lama, layar mati, atau sistem membersihkan proses di background. Ini tergantung merk HP. Di beberapa HP, perlu menyetel baterai aplikasi ke **Tidak dibatasi / Unrestricted** dan mengizinkan aplikasi berjalan di background. Walau begitu, jangan menganggap bot pasti awet semalaman. Kalau putus, reconnect akan jalan lagi begitu prosesnya hidup.

Sebagian server melarang bot atau bot AFK. Pakai DutaCRAFT di server milikmu sendiri, atau di server yang secara jelas mengizinkan bot. Risiko kena banned itu nyata.

DutaCRAFT bukan produk resmi Minecraft, Mojang, atau Microsoft.

## Data dan password

Profil bot disimpan di folder privat aplikasi (`filesDir`) dengan izin file `0600`, dan backup Android untuk aplikasi ini dimatikan. Field password di file profil juga sudah terenkripsi AES-GCM dengan kunci acak per instalasi yang ikut disimpan di folder privat yang sama.

Jadi enkripsi ini melindungi file profil itu sendiri. Dia tidak membuat HP yang sudah di-root jadi aman, karena kunci dan file-nya sama-sama bisa dibaca root.

UI dan runtime Node di dalam aplikasi berbicara lewat API lokal `127.0.0.1:3210`. Mulai vc56 API itu memakai token acak per instalasi, jadi aplikasi lain di HP yang sama tidak bisa langsung mengontrol bot hanya dengan membuka port tersebut.

Jangan pernah membagikan file profil, file token, atau isi folder privat aplikasi ke siapa pun.

Catatan soal masa lalu: ZIP lama di repo pendahulu pernah memuat password bot asli dan satu URL webhook. Kredensial itu harus dianggap sudah bocor. Password bot di server dan webhook lamanya sudah harus diganti atau dihapus, walaupun file-nya tidak ada lagi di repo sekarang.

## Build dari source

Build dilakukan GitHub Actions lewat workflow [build-apk.yml](.github/workflows/build-apk.yml). Runtime Node.js Mobile dan dependensi Mineflayer tidak di-commit. Workflow yang mengunduhnya, menguncinya ke versi tertentu, lalu membangun APK split per ABI dan bundle AAB.

File keystore dan password signing **tidak ada di repo**. CI mengambilnya dari GitHub Actions Secrets dengan nama:

- `BOTDUTA_KEYSTORE_B64`
- `BOTDUTA_STORE_PASSWORD`
- `BOTDUTA_KEY_ALIAS`
- `BOTDUTA_KEY_PASSWORD`

Di komputer lokal tanpa secret itu, Gradle akan memakai debug signing bawaan Android. APK hasil build lokal seperti itu tidak bisa menimpa instalasi dari rilis GitHub.

Kalau mau build sendiri di fork, isi keempat secret itu dulu baru jalankan workflow dari tab Actions. Nama secret di workflow boleh diganti ke nama caramu sendiri, asal isinya konsisten.

## Struktur source

- `app/src/main/java/site/serbatools/botduta` — host Android: WebView dan foreground service pemilik runtime.
- `app/src/main/assets/index.html` — seluruh UI aplikasi.
- `app/src/main/assets/nodejs-project/main.js` — jembatan UI ke engine bot dan API lokal.
- `app/src/main/assets/nodejs-project/botduta/features` — fitur bot per modul: autologin, reconnect, attack, fishing, miner, dan modul lain yang belum aktif di UI.

Nama package dan beberapa path internal masih memakai kata lama. Itu disengaja supaya update tetap bisa menimpa aplikasi lama tanpa uninstall paksa, dan tidak ada data pengguna yang hilang hanya karena ganti nama folder.

## Lapor masalah

Pakai GitHub Issues. Sertakan model HP, versi Android, versi server Minecraft, dan langkah yang terjadi. Tempel log singkat kalau ada.

Jangan tempel password bot, token, URL webhook, atau isi file profil ke Issue. Kalau ragu, potong dan sensor dulu. Log yang bersih tanpa password jauh lebih berguna daripada log lengkap yang membocorkan akun sendiri.
