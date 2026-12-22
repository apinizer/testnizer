---
title: Sertifikalar
description: mTLS için istemci sertifikaları ve öz imzalı sunucular için özel CA sertifikaları ekleyin.
order: 5
section: Kılavuzlar
---

Testnizer sertifikaları proje başına yönetir. Her projenin kendi sertifika deposu
vardır — bir projeye eklediğiniz sertifikalar diğerlerinde görünmez.

## Sertifika deposu

Ağaçta projeye sağ tıklayın, **Proje ayarları**'nı seçin ve **Sertifikalar**'ı açın.
Depoda iki bölüm vardır:

- **İstemci sertifikaları** — TLS el sıkışması sırasında sunucuya sunulur
  (karşılıklı TLS / mTLS)
- **CA sertifikaları** — sunucu sertifikalarını doğrulamak için güven çıpasına
  eklenir

## İstemci sertifikaları (mTLS)

İstemci sertifikaları, herhangi bir HTTP kimlik doğrulamasından önce TLS
katmanında sunucunun kimliğinizi doğrulamasını sağlar. Bu durum şu alanlarda
yaygındır:

- Bankacılık ve finansal hizmetler API'leri
- Dahili kurumsal servisler
- `require_client_cert` ile yapılandırılmış API gateway'leri
- Kamu / kamu sektörü uç noktaları

### Desteklenen formatlar

| Format | Uzantı | Notlar |
|---|---|---|
| PEM sertifika + PEM özel anahtar | `.pem` / `.crt` + `.key` | Linux/macOS'ta en yaygın |
| PFX / PKCS#12 paketi | `.pfx` / `.p12` | Windows'ta yaygın; parola ifadesi gerekebilir |
| Kayıtlı bir keystore girişi | — | [Keystore kütüphanenizdeki](/tr/docs/keystore-studio) bir depodan alias |

### Dosya yerine keystore kullanmak

Sertifika, [Keystore Studio](/tr/docs/keystore-studio)'da açtığınız bir JKS ya
da PKCS#12 içinde zaten duruyorsa, önce dosya dışa aktarmak yerine doğrudan
alias'ı gösterebilirsiniz. Depoyu seçin, alias'ı seçin, bitti.

Özel anahtar uygulamanın main process'inde kalır — TLS bağlamını kurmak için
kullanılır ve renderer'a hiç ulaşmaz; dolayısıyla pencerede, bir logda ya da
dışa aktarılmış bir projede görünemez.

Bu bir eklemedir: yukarıdaki dosya seçiciler değişmedi ve varsayılan olarak
kalıyor. Keystore bir kaynak daha, yerine geçen bir şey değil.

### İstemci sertifikası ekleme

1. **İstemci Sertifikaları** altında **İstemci Sertifikası Ekle**'ye tıklayın ve
   sertifika dosyasını seçin (`.crt`, `.cer` veya `.pem`)
2. Yeni satıra sunucunun host'unu yazın. Yazana kadar sertifika **her** host'la eşleşir
3. Özel anahtarı **KEY dosyası**'ndan seçin. `.pfx` / `.p12` paketi için bunun yerine
   **PFX dosyası**'nı kullanın; paket seçilince CRT ve KEY dosyalarının yerine geçer
4. Anahtarın ya da paketin parolası varsa **Passphrase** alanına yazın

Kaydet düğmesi yoktur; her değişiklik yapıldığı anda kaydedilir. Satırın başındaki
onay kutusu sertifikayı açar ya da kapatır.

### Host eşleştirme

Testnizer, sertifikanın host'unu istek URL'sindeki host'la karşılaştırır. Alana
yapıştırılan şema, port ya da yol yok sayılır.

| Host | Eşleşir |
|---|---|
| `api.example.com` | Yalnızca o host |
| `*.example.com` | `example.com` ve tüm alt etki alanları |
| `*` ya da boş | Her host |

Birden fazla etkin istemci sertifikası aynı host'la eşleşirse **en son eklenen**
kullanılır; daha önce eklenen bir sertifika host'u birebir yazsa bile. Çakışan
host'lardan kaçının ya da gerekmeyen sertifikaları kapatın.

### Koşular da istemci sertifikası sunar

**Collection Runner**, **test suite'leri** ve **zamanlanmış koşular**, Send ile
birebir aynı sertifika mantığını kullanır — Send'e bastığınızda mTLS ile kimlik
doğrulayan bir istek, bir koşuda da aynı şekilde doğrular.

Sertifikalar yine isteğin host'una göre eşleştirilir; ancak host'u `*` olan bir
istemci sertifikası, koleksiyonun dokunduğu **her** host'la eşleşir — üçüncü
taraf API'ler dahil. Her istemci sertifikasına spesifik bir host verin; joker
karakter CA / güven girdileri için sorun değildir, ama bir istemci sertifikası
için kimliğinizin koşudaki her host'a sunulması anlamına gelir.

Hatalar sessiz kalmaz: eşleşen ama yüklenemeyen bir sertifika, isteği sessizce
kimliksiz göndermek yerine o tek isteği net bir mesajla başarısız kılar.
`pm.sendRequest(...)` iki yolda da proje sertifikası eklemez.

## CA sertifikaları (özel güven çıpaları)

Sunucunuz özel bir CA tarafından imzalanmış bir sertifika sunduğunda bunu kullanın
— kendi PKI'nızı yönettiğiniz kurumsal ağlarda ve internetsiz ortamlarda yaygındır.

İstekler işletim sisteminin güven deposunu kullanmaz. Özel CA'nız bilgisayarınızda
yüklü olsa bile onu buraya ekleyin.

### CA sertifikası ekleme

**CA Sertifikaları** altında **CA Sertifikası Ekle**'ye tıklayın ve CA'nın `.crt`, `.cer`
veya `.pem` dosyasını seçin. Satırın başındaki onay kutusu onu açar ya da kapatır.

CA, o projeden yapılan tüm HTTPS, WebSocket (wss://) ve gRPC TLS bağlantılarına
uygulanır.

## Güvenlik notları

Testnizer, seçtiğiniz sertifika ve anahtar dosyalarını uygulama veri dizinindeki `certs`
klasörüne kopyalar ve oradan okur. Testnizer bu kopyaları **şifrelemez**: macOS ve
Linux'ta onları yalnızca sizin kullanıcı hesabınız okuyabilir, ama o klasörü okuyabilen
herkes anahtarları da okuyabilir. Bu önemliyse anahtarı parolayla koruyun ve disk
şifrelemesi kullanın.

Parola, işletim sistemi anahtarlığıyla (Electron `safeStorage`) şifrelenir. Linux'ta
anahtarlık yoksa şifrelenmeden saklanır.

## Git ve proje dosyalarında sertifikalar

Sertifika kayıtları projenin parçasıdır; Git ve proje dosyalarıyla taşınırlar ama sırlar
taşınmaz: bir sertifika **parolası** ya da keystore anahtar parolası boş değer olarak yazılır ve
bir çekme ya da içe aktarma yerel değerinizin üzerine yazmaz. Dosyaları (`.crt`, `.key`,
`.pfx`), keystore girdisi veya parolası bu bilgisayarda bulunmayan sertifika **devre dışı**
gelir; böylece yüklenemeyen bir sertifika o host'a giden her isteği başarısız kılmaz. Dosyaları
ekledikten sonra etkinleştirin. Bir çekme, bir sertifika için zaten sahip olduğunuz etkin ya da
devre dışı durumunu korur.

macOS'ta dosya seçiciler adı `.jks`, `.p12`, `.pfx` veya `.keystore` ile biten klasörleri
dosya gibi değil, içine göz atabileceğiniz klasör olarak açar.

## gRPC sertifikaları

gRPC TLS, aynı proje sertifika deposunu kullanır. gRPC düzenleyicisinin **Bağlantı**
panelinde **Karşılıklı TLS**'yi seçin ve sunucunuzla eşleşen ana bilgisayar adı
kalıbını seçin. Ayrıntılar için [gRPC kılavuzuna](/tr/docs/protocols/grpc) bakın.
