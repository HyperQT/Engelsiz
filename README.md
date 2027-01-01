# Engelsiz

Windows için açık kaynaklı DNS ve bağlantı aracı. Bilgisayarda yerel bir DNS sunucusu çalıştırır ve TLS bağlantılarının
ilk mesajını parçalara bölerek gönderir. VPN değildir, trafiği başka bir sunucudan geçirmez.

*An open-source DNS and connection tool for Windows. [Disclaimer in English](#disclaimer)*

![Engelsiz penceresi](belgeler/pencere.png)

**[⬇ Son sürümü indir](https://github.com/HyperQT/Engelsiz/releases/latest)** · Windows 10 ve 11 (64 bit)

## Kurulum

1. Zip'i indir ve bir klasöre çıkar.
2. `Engelsiz.exe`'yi aç. Program imzasız olduğu için Windows "Bilgisayarınızı korudu" diyebilir:
   **Ek bilgi → Yine de çalıştır**.
3. **Kur** düğmesine bas, Windows izin isteyince **Evet** de.
4. Büyük düğme yeşil olunca açık olan tarayıcıyı ve programları tamamen kapatıp aç.

Artık bilgisayar açılınca kendiliğinden çalışır. İndirdiğin klasörü silebilirsin; pencere Başlat menüsünde durur.
Ayrıca bir şey kurmak gerekmez, Node.js paketin içinde gelir.

**Silmek için:** Windows Ayarlar → Uygulamalar → Engelsiz → Kaldır. DNS ayarın eski hâline döner.

## Nasıl çalışır?

Ağ filtreleri bir siteye erişimi genellikle iki yerde keser:

1. **DNS'te:** Sitenin gerçek adresi yerine bir uyarı sayfasının adresi verilir.
2. **Bağlantının başında:** İlk mesajda (TLS selamı) sitenin adı okununca bağlantı koparılır.

Engelsiz bilgisayarın DNS'i olur. Bir site için uyarı sayfasının adresi gelirse programa kendi adresini verir, sitenin
gerçek adresini başka bir DNS'ten sorar ve ilk mesajı parçalara bölerek gönderir. Bu, TLS standardının izin verdiği bir
yoldur, site bunu normal kabul eder. Filtrelenmeyen siteler Engelsiz'e hiç uğramaz.

- **VPN değildir:** Trafik yurt dışına dolaşmaz, ping artmaz. IP adresini ya da konumunu gizlemez.
- **Şifreleme bozulmaz:** Bağlantı sitenin gerçek sertifikasıyla uçtan uca şifrelidir, Engelsiz içeriği göremez.
- **Filtre değişirse** Engelsiz bildiği öteki yolları kendisi dener ve çalışana geçer.

## Sınırları

- Konumunu değiştirmez. Ülkeye göre kendisi kısıtlama koyan siteler aynı kalır.
- Doğrudan IP adresiyle kesilen sunuculara etkisi yoktur.
- Yalnızca web bağlantılarıyla (TCP, TLS) ilgilenir, doğrudan UDP bağlantıları ondan geçmez.
- Hiçbir yöntem işe yaramazsa büyük düğme turuncu olur ve altında nedeni yazar.

## Gizlilik ve güvenlik

- Hiçbir kullanım bilgisi toplanmaz, hiçbir yere gönderilmez. Girilen bazı sitelerin adı yalnızca senin
  bilgisayarındaki kayıt dosyasına yazılır.
- Filtrelenen sitelerin adresi Yandex'in DNS'ine, olmazsa Cloudflare'e sorulur. Gerisi her zamanki DNS'ine gider.
- Çalışıp çalışmadığını anlamak için belirli aralıklarla discord.com'a kısa bir bağlantı kurar.
- Engelsiz'i yalnızca senin bilgisayarın kullanabilir (127.0.0.1), dışarıya kapı açmaz.
- Program Files'a kurulur; dosyalarını yalnızca yönetici değiştirebilir.
- Engelsiz çökerse hizmet onu yeniden başlatır, o arada eski DNS'i geri verir. İnternet kesilmez.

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

## Sorumluluk reddi

- Engelsiz olduğu gibi sunulur, hiçbir garantisi yoktur. Kullanımından doğabilecek zararlardan geliştiriciler sorumlu
  değildir.
- Bazı ülkelerde erişimi kısıtlanmış sitelere girmek ya da bu tür araçları kullanmak kurallara tabi olabilir. Yaşadığın
  yerin yasalarına, kullandığın ağın ve hizmetlerin koşullarına uymak senin sorumluluğundadır.
- Engelsiz hiçbir içerik barındırmaz, sunmaz ve önermez. Yasa dışı bir amaçla kullanma.
- Bağımsız bir projedir. Adı geçen ya da kodda yer alan hiçbir hizmet, site veya şirketle bağı yoktur, onlar
  tarafından desteklenmez. Markalar sahiplerine aittir.

## Disclaimer

- Engelsiz is provided "as is", without warranty of any kind. The developers are not liable for any damage arising from
  its use.
- Accessing restricted websites, or using tools like this one, may be regulated where you live. You are responsible for
  complying with your local laws and with the terms of the networks and services you use.
- Engelsiz does not host, provide or recommend any content. Do not use it for unlawful purposes.
- This is an independent project. It is not affiliated with or endorsed by any service, website or company mentioned
  here or in the code. Trademarks belong to their owners.

## Lisans

[MIT](LICENSE). Paketin içindeki Node.js kendi lisansıyla gelir (`node/NODE-LISANS.txt`).
