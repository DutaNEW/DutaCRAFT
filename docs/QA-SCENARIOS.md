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
- Aplikasi terpasang di HP uji (build rilis ini juga tidak menjalankan emulator CI — runner emulator tidak andal); catat versi aplikasi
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

| QA-16 | Auto-restore setelah proses mati | Jalankan bot, matikan proses aplikasi (swipe recents / force-stop lalu buka lagi), autoReconnect aktif | Bot tersambung kembali otomatis tanpa menekan Connect; fitur pulih lewat resume |
| QA-17 | Diagnostik background tanpa kartu UI | Panggil `/runtime-diagnostics`; ubah izin notifikasi/optimasi baterai di setting sistem lalu periksa lagi | Field `backgroundStatus` dan `runtimeHeartbeat` berubah sesuai kondisi HP. Kartu Background & baterai sudah dihapus dari Pengaturan (keputusan user: tidak berguna); mesin heartbeat/diagnostik tetap jalan |
| QA-18 | Home/layar mati lintas perangkat | Ulangi QA-13 di stock Android dan satu HP OEM; catat model + setting baterai | Hasil dicatat per perangkat sebagai matriks; bila terputus, auto-restore QA-16 yang menutup |
| QA-19 | Pemulihan jeda beku (Transsion/XOS) | Bot login terkonfirmasi, Home + layar mati 3 menit pada HP yang tetap membekukan proses meski setting OEM sudah benar, lalu buka app | Log memuat `Proses sempat beku ~… dtk` dan bot reconnect dalam hitungan detik setelah thaw (bukan menunggu ECONNABORTED); tanpa jeda beku tidak ada reconnect paksa |
| QA-20 | RAM rendah (device 3 GB) | Di HP RAM ≤3 GB: ukur PSS DutaCRAFT saat idle dan saat 1 bot online 10 menit (opsi pengembang > Layanan berjalan / Memori), bandingkan sebelum/sesudah optimasi | PSS stabil tidak terus tumbuh; bot tetap login/reconnect normal; engine Macro/AutoBuy tidak termuat sampai fitur dipakai (heap awal lebih kecil dari build sebelumnya) |
| QA-21 | Zona waktu log | HP diset ke zona waktu non-UTC (mis. Asia/Jakarta); buat satu baris log lalu Salin catatan dan bandingkan jamnya dengan jam HP | Jam pada Log mesin, file log, dan hasil Salin catatan sama dengan waktu lokal HP (offset tertulis di file log); heartbeat/diagnostik tetap benar |
| QA-22 | Delay minimum command autologin | Login di server AuthMe dari spawn sampai pindah server; periksa stempel waktu antar-command di log/console mock (scripts/test-autologin.js P16) | Tidak ada command autologin (probe/register/login/koreksi Usage/probe konfirmasi/pindah server/late watcher) yang terkirim 0 detik; jarak antar-command minimal ~2000 ms (default produksi), alur register/login tetap utuh |

## Catatan status fitur

Auto Buy, Auto Storage, dan Macro saat ini **tersembunyi dari UI rilis**
(keputusan produk sejak vc44) — kode engine-nya tetap ada untuk
pengembangan. Skenario di atas hanya dijalankan pada build pengembangan
atau sebelum fitur dibuka kembali; jangan mengubah engine tanpa menambah
skenario baru di dokumen ini lebih dulu.
