# Engelsiz

Discord, Roblox ve engelli siteleri **VPN'siz** açan küçük bir Windows programı.

![Engelsiz penceresi](belgeler/pencere.png)

**[⬇ Son sürümü indir](https://github.com/HyperQT/Engelsiz/releases/latest)** · Windows 10 ve 11 (64 bit)

## Kurulum

1. Zip'i indir ve bir klasöre çıkar.
2. `Engelsiz.exe`'yi aç. Program imzasız olduğu için Windows "Bilgisayarınızı korudu" diyebilir:
   **Ek bilgi → Yine de çalıştır**.
3. **Kur** düğmesine bas, Windows izin isteyince **Evet** de.
4. Büyük düğme yeşil olunca tarayıcıyı, Discord'u ve Roblox'u tamamen kapatıp aç.

Artık bilgisayar açılınca kendiliğinden çalışır. İndirdiğin klasörü silebilirsin; pencere Başlat menüsünde durur.
Ayrıca bir şey kurmak gerekmez, Node.js paketin içinde gelir.

**Silmek için:** Windows Ayarlar → Uygulamalar → Engelsiz → Kaldır. DNS ayarın eski hâline döner.

## Ne yapar?

İnternet şirketi engelli siteleri iki yolla kapatır:

1. **DNS'i bozar:** "discord.com nerede?" sorusuna gerçek adres yerine engel sayfasının adresini verir.
2. **İsmi görünce keser:** Gerçek adrese bağlansan bile, bağlantının ilk mesajında (TLS selamı) sitenin adı geçtiği an
   hattı koparır.

Engelsiz bilgisayarın DNS'i olur. Bir program engelli bir site sorduğunda ona kendi adresini verir, sitenin gerçek
adresini engelsiz bir DNS'ten bulur ve ilk mesajı parçalara bölerek gönderir. Filtre ismi bir arada göremez, site ise
bunu normal kabul eder. Engelli olmayan siteler Engelsiz'e hiç uğramaz.

- **VPN değildir:** Trafik yurt dışına dolaşmaz, ping artmaz. IP adresini ya da konumunu gizlemez.
- **Şifreleme bozulmaz:** Bağlantı sitenin gerçek sertifikasıyla uçtan uca şifrelidir, Engelsiz içeriği göremez.
- **Filtre değişirse** Engelsiz bildiği öteki yolları kendisi dener ve çalışana geçer.

## Neyi açamaz?

- Türkiye'yi kendisi engelleyen siteler (bunun için VPN gerekir).
- Doğrudan IP adresi engellenmiş sunucular.
- Oyunların maç sırasındaki doğrudan (UDP) bağlantıları, oyunun maç sunucuları ayrıca engelliyse.
- İnternet şirketi bütün yolları keserse: büyük düğme turuncu olur ve altında nedeni yazar.

## Gizlilik ve güvenlik

- Hiçbir kullanım bilgisi toplanmaz, hiçbir yere gönderilmez. Girilen bazı sitelerin adı yalnızca senin
  bilgisayarındaki kayıt dosyasına yazılır.
- Engelli sitelerin adresi Yandex'in DNS'ine, olmazsa Cloudflare'e sorulur. Gerisi her zamanki DNS'ine gider.
- Engelsiz'i yalnızca senin bilgisayarın kullanabilir (127.0.0.1), dışarıya kapı açmaz.
- Program Files'a kurulur; dosyalarını yalnızca yönetici değiştirebilir.
- Engelsiz çökerse hizmet onu yeniden başlatır, o arada eski DNS'i geri verir. İnternet kesilmez.

Engel aşmanın hukuki durumu ülkeden ülkeye değişir. Kullanmak senin sorumluluğundadır.

## Sorun çıkarsa

- **Bir program hâlâ giremiyorsa** onu tamamen kapatıp aç, eski adresi hafızasında tutuyordur.
- **"Bütün programlar modu açılamadı":** 53 ya da 443 numaralı kapıyı başka bir program kullanıyor olabilir.
  Penceredeki **Kayıt** sayfası sebebini yazar.
- **Çözemediysen** [buraya yaz](https://github.com/HyperQT/Engelsiz/issues). Kayıttan bir şey eklersen içindeki
  site adlarına bak, paylaşmak istemediklerini sil.

## Geliştirenler için

Windows'un kendi C# derleyicisi ve Node.js 20 ya da yenisi yeter, başka bağımlılık yok.

```powershell
npm test         # motorun testleri
.\derle.cmd      # Engelsiz.exe'yi yapar
powershell -ExecutionPolicy Bypass -File paketle.ps1   # dagitim\Engelsiz-<sürüm>.zip
```

| Dosya                   | Ne                                                                                |
| ----------------------- | --------------------------------------------------------------------------------- |
| `arayuz/`               | Pencere (`Engelsiz.cs`, `Tema.cs`) ve Windows hizmeti ile kurulum (`Hizmet.cs`)   |
| `engelsiz.js`, `lib/`   | Motor: DNS sunucusu, site adı okuyucu, TLS selamını bölen ve bağlantıyı taşıyan kod |
| `Engelsiz-konsol.cmd`   | Motoru kurmadan, konsolda çalıştırır (yalnız tarayıcılar)                         |
| `kanca.js`              | Kurmadan, tek bir Node programına yüklenebilen yol                                |
| `test/kurulum.ps1`      | Paketi boş bir Windows'ta kurar, dener ve siler (GitHub Actions'ta çalışır)       |

`v1.2.3` gibi bir etiket gönderilince GitHub Actions paketi yapar, kurup dener ve sürümü yayınlar.
