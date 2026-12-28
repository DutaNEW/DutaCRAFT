# Skenario QA Bot DutaCRAFT

Dokumen ini mengubah pengujian manual fitur bot menjadi daftar skenario
tertulis yang bisa diulang: satu skenario = satu tujuan, langkahnya tetap,
dan ada bukti lulus/gagal yang jelas (biasanya baris log di halaman Log).
Kerangka penilaian mengikuti skill `minecraft-bot-qa` di folder `skills/`
lokal: bot sungguhan masuk ke server uji, skenario dijalankan, hasilnya
dinilai dari assertion + log terstruktur — bukan dari kesan visual saja.

## Prasyarat

- Server uji Minecraft (Paper/Velocity) khusus pengembangan. **Jangan**
  memakai server publik dengan akun utama untuk pengujian destruktif.
- Akun bot sekali pakai (throwaway) untuk tiap rangkaian uji.
- Aplikasi terpasang di emulator (CI) atau HP uji; catat versi aplikasi
  (`Pengaturan`/`/runtime-diagnostics`) pada setiap hasil uji.
- Untuk tiap skenario: catat `PASS`/`FAIL` + salin baris log yang relevan.

## Skenario koneksi & alamat server

| ID | Skenario | Langkah | Harapan (assertion) |
|---|---|---|---|
| QA-01 | SRV otomatis | Domain dengan catatan SRV, port `25565`, "Cari server otomatis" aktif | Bot terhubung ke port SRV tujuan; diagnostik menunjukkan sumber `SRV` dan port SRV yang benar |
| QA-02 | Port manual | Port SRV diisi manual, "Cari server otomatis" nonaktif | Bot terhubung langsung ke host:port tersebut (`DIRECT`) |
| QA-03 | Tanpa SRV | IP/domain langsung tanpa SRV, port server biasa | Bot terhubung ke port yang diisi (`DIRECT`) |
| QA-04 | Jaringan memblokir DNS UDP | Blokir UDP/53 keluar di jaringan uji, ulangi QA-01 | Pencarian SRV tetap berhasil lewat cadangan DoH, atau gagal dengan jelas dan jatuh ke `DIRECT` — tidak diam-diam salah port tanpa pesan |

## Skenario AutoLogin & reconnect

| ID | Skenario | Langkah | Harapan (assertion) |
|---|---|---|---|
| QA-05 | Register AuthMe | Server uji dengan AuthMe, akun bot baru, password tersimpan | Bot ter-register lalu masuk; log menunjukkan urutan register → login berhasil |
| QA-06 | Login saja | Akun sudah terdaftar, bot dihidupkan ulang | Bot login tanpa register ulang; password tidak muncul di log/UI |
| QA-07 | Perintah kustom | Isi perintah daftar/masuk kustom dengan `{password}`/`{username}` | Perintah terkirim persis sesuai pola; placeholder terganti benar |
| QA-08 | Password salah | Sengaja isi password salah | Bot berhenti mencoba dengan pesan jelas — tidak loop login tanpa akhir |
| QA-09 | Reconnect & resume | Putus koneksi (restart server uji) saat bot jalan, reconnect aktif | Bot tersambung kembali otomatis dan melanjutkan dari state resume |

## Skenario fitur permainan

| ID | Skenario | Langkah | Harapan (assertion) |
|---|---|---|---|
| QA-10 | Auto Attack | Aktifkan Auto Attack, spawn mob hostile di dekat bot | Mob diserang sampai mati; pemain lain tidak terserang |
| QA-11 | Auto Fishing | Beri joran, aktifkan Auto Fishing di dekat air | Joran dilempar, ikan terambil ke inventory; berhenti aman bila inventory penuh |
| QA-12 | Auto Miner | Aktifkan Auto Miner menghadap dinding | Bot menggali lurus maks. 5 blok lalu berhenti; tidak jatuh ke lubang/lava |

## Skenario runtime & keamanan lokal

| ID | Skenario | Langkah | Harapan (assertion) |
|---|---|---|---|
| QA-13 | Layar mati 10 menit | Bot jalan, layar HP dimatikan 10 menit | Bot tetap online; bila terputus, reconnect setelah perangkat bangun |
| QA-14 | API tanpa token | Panggil API lokal tanpa/salah token (Bukti vc56) | Respons `401`; origin web asing `403` |
| QA-15 | Update aplikasi | Timpa APK lama dengan versi baru (signing sama) | Data bot & settings tetap; runtime ter-ekstrak ulang versi baru |

## Catatan status fitur

Auto Buy, Auto Storage, dan Macro saat ini **tersembunyi dari UI rilis**
(keputusan produk sejak vc44) — kode engine-nya tetap ada untuk
pengembangan. Skenario di atas hanya dijalankan pada build pengembangan
atau sebelum fitur dibuka kembali; jangan mengubah engine tanpa menambah
skenario baru di dokumen ini lebih dulu.
