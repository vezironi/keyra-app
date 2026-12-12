# Keyra senkronizasyon temeli — tasarım

Tarih: 2026-12-12 · Durum: onay bekliyor · Aşama 1/4

## Amaç ve neden

Keyra bugün yalnızca tek bir bilgisayarda, yerel ve şifreli bir dosyada çalışıyor. Hedef, herkesin ücretsiz kaydolabildiği bir hizmete dönüşmesi: aynı hesapla masaüstü uygulaması, Android (Kotlin) ve iOS (Swift, Liquid Glass) aynı kasayı kullanacak, birinde yapılan değişiklik diğerlerine gelecek. Gelir modeli yok; isteyen Buy Me a Coffee üzerinden bahşiş bırakır. Sunucu masrafını proje sahibi karşıladığı için maliyet düşük tutulmalı.

Bu belge dört aşamanın ilki olan **senkronizasyon temelini** tarif eder. Diğer aşamalar ayrı ayrı tasarlanacak:

1. **Bu belge:** şifreleme/senkronizasyon protokolü, sunucu, masaüstü uygulamasının senkronizasyonu.
2. Android uygulaması (Kotlin, Jetpack Compose).
3. iOS uygulaması (Swift/SwiftUI, Liquid Glass). Önce WSL'de xtool ile, kişisel test için; yayın sonra Mac ile.
4. Chrome eklentisinin doğrudan sunucuya bağlanması, web kasası, web sitesinde dashboard.

Protokol belgesi, Kotlin ve Swift istemcilerinin bu belgeye bakıp birebir uyumlu yazılabileceği kadar kesin olmalı.

## Hedefler

- Kayıt, e-posta doğrulama ve giriş; isteğe bağlı TOTP ile iki adımlı hesap girişi.
- Sıfır bilgi (zero-knowledge): sunucu ana parolayı, kasa anahtarını ya da herhangi bir öğenin düz içeriğini hiçbir zaman görmez.
- Öğe bazında senkronizasyon: bir öğe değişince yalnızca o öğe gönderilir.
- Masaüstü uygulaması çevrimdışı çalışmaya devam eder, bağlantı gelince senkronize olur.
- Mevcut yerel kasa kullanıcıları, verilerini kaybetmeden "Hesaba bağla" ile hesaba geçebilir.
- Hesap istemeyen kullanıcılar yalnızca yerel modda kullanmaya devam edebilir.
- Aynı sunucu kodu hem Vercel'de hem kendi makinede (Docker) çalışır.
- Rust (masaüstü), Kotlin ve Swift için ortak test vektörleri.

## Hedef olmayanlar (bu aşamada)

- Öğe paylaşımı (aile/ekip). Veri yapısı buna kapı bırakır ama paylaşım yapılmaz.
- Android ve iOS uygulamaları (aşama 2–3), web kasası, eklenti değişiklikleri, dashboard (aşama 4).
- Ödeme, abonelik planı, reklam.
- Anlık (push/WebSocket) senkronizasyon; yoklama (polling) yeterli.
- Kurumsal giriş (SSO), hesap içinde birden çok kasa.

## Asla olmaması gerekenler

- Sunucunun ya da sunucu loglarının ana parolayı, kasa anahtarını veya düz kasa içeriğini görmesi.
- Hesaba geçişte ya da senkronizasyon çakışmasında bir öğenin sessizce kaybolması.
- Mevcut yalnızca-yerel kullanıcıların uygulama güncellemesiyle kasalarını açamaz hale gelmesi.
- E-posta adresinin kayıtlı olup olmadığının giriş/ön-giriş uç noktalarından anlaşılabilmesi (kullanıcı tespiti).

## Kısıtlar

- **Alan adı:** API `https://api.keyra.app` üzerinde çalışır.
- **Barındırma:** Öncelik Vercel. Kod, Vercel'e bağımlı olmamalı; aynı uygulama Docker ile sahibin kendi makinesinde de çalışabilmeli.
- **Vercel sınırları:** Fonksiyon isteği en fazla 4,5 MB; kalıcı bağlantı yok; Hobby planı ticari olmayan kullanım içindir (kullanım büyürse Pro gerekebilir).
- **Mevcut şifreleme:** Argon2id (64 MiB, 3 geçiş, 4 kulvar) ve XChaCha20-Poly1305. Masaüstünde Rust'ta (`src-tauri/src/vault.rs`, `attachments.rs`) uygulanmış durumda. Android (lazysodium) ve iOS (swift-sodium) libsodium ile aynısını yapabilir.
- **Mevcut veri modeli:** Kasa, ön yüzün sahibi olduğu tek bir JSON belgesi (`VaultData`, `src/lib/types.ts`): öğeler, klasörler, koleksiyonlar, abonelikler, kategoriler, ayarlar, çöp kutusu, ihlal sonuçları.
- **Ekler:** Masaüstünde ayrı şifreli dosyalar; kişi başı toplam **100 MB** sınır.
- **KVKK:** E-posta adresi ve IP kişisel veridir. Gizlilik politikası ve kullanım şartları gerekir; loglar sınırlı süre tutulur.

## Yaklaşımlar

Konuşmada değerlendirilen yollar:

1. **Her yerde Tauri:** Tek React arayüzü Tauri 2 ile mobile; web'de WASM'a derlenmiş Rust şifrelemesi. Tek kod tabanı ama mobil desteği genç ve platforma özel his zayıf.
2. **Önce PWA:** En hızlı ve ucuz yol, ama telefonda otomatik doldurma olmaz ve iOS kısıtlamaları var.
3. **Her platform kendi diliyle** — **seçilen.** Sunucu ve masaüstü mevcut yığında kalır; Android Kotlin, iOS Swift/SwiftUI ile yazılır. Gerekçe: her platformda en iyi his (iOS'ta Liquid Glass) ve otomatik doldurma uzantılarına doğrudan erişim. Bedeli: aynı protokolün üç dilde uygulanması; bu yüzden protokolün yazılı tarifi ve ortak test vektörleri bu aşamanın merkezinde.

Sunucu için TypeScript (Hono) ve PostgreSQL önerildi ve kabul edildi. Uygulama zaten TypeScript, bu yüzden tipler paylaşılabilir. Şifreleme istemcide yapıldığı için sunucu dilinin güvenliğe etkisi yok.

## Kararlar

### Proje sahibinin kararları

- Herkesin kaydolabildiği bir hizmet olacak.
- Tamamen ücretsiz olacak; Buy Me a Coffee bağlantısı uygulamada ve sitede yer alacak.
- İlk sürüm paylaşımsız; paylaşım sonra eklenecek.
- Her platform kendi diliyle yazılacak; web kasası ve dashboard sonraya kalıyor.
- Önerilen davranışlar onaylandı: sıfır bilgi şifreleme, öğe bazında son-yazan-kazanır birleştirme, masaüstünün çevrimdışı çalışması ve yerel mod, abonelik verilerinin de senkronize olması, 100 MB ek sınırı, e-posta doğrulama ve istek sınırlama, masaüstüne özel özelliklerin masaüstünde kalması.
- API alan adı `api.keyra.app`; sağlayıcı mümkünse Vercel, değilse sahibin kendi makinesi.
- Ana parola unutulursa **kurtarma kiti ile kurtarma** yapılabilir (ayrıntılar aşağıda "Kurtarma" bölümünde).

### Claude'un kararları (düzeltilebilir)

Aşağıdakiler konuşmada önerildi ya da bu belgede netleştirildi.

#### Anahtar hiyerarşisi

```
ana parola ──Argon2id(salt_hesap, 64 MiB/3 geçiş/p=1)──▶ ana anahtar (32 B)
ana anahtar ──HKDF-SHA256(info="keyra-auth-v1")──▶ kimlik anahtarı → sunucuya giden "authKey"
ana anahtar ──HKDF-SHA256(info="keyra-wrap-v1")──▶ sarma anahtarı
rastgele kasa anahtarı (32 B, kayıtta üretilir)
    ├─ sarma anahtarıyla XChaCha20-Poly1305 ile sarılır → sunucuda "wrappedVaultKey"
    └─ kurtarma koduyla türetilen anahtarla sarılır → sunucuda "recoveryWrappedVaultKey"
her kayıt (öğe, klasör, …) kasa anahtarıyla şifrelenir
```

- **Argon2id ayarı:** Hesap anahtarı p=1 ile türetilir, çünkü Android ve iOS'taki libsodium yalnızca tek kulvarı destekler. Yerel kasa dosyası formatı (p=4) değişmez. Parametreler hesap başına saklandığı için ileride yükseltilebilir. *(Claude'un kararı.)*
- **Hesap tuzu:** `salt_hesap`, 16 rastgele bayttır ve kayıtta üretilir. Ön-giriş uç noktası e-postaya karşılık tuzu ve KDF parametrelerini döner. Kayıtlı olmayan e-postalar için `HMAC(sunucu_sırrı, e-posta)` ile türetilmiş, her seferinde aynı sahte bir tuz döner; böylece e-postanın kayıtlı olup olmadığı anlaşılamaz.
- **Sunucu tarafı:** Sunucu `authKey`'i doğrudan saklamaz; kendi tuzuyla Argon2id'den geçirip özetini saklar.
- **Parola değişimi:** Yalnızca kasa anahtarı yeniden sarılır. Kayıtların yeniden şifrelenmesi gerekmez.
- **Kurtarma kiti:** Kayıt sonunda indirilen PDF; e-posta ve 128 bit rastgele bir kurtarma kodu (gruplanmış, okunabilir) içerir. Ayrıntılar "Kurtarma" bölümünde.

#### Kurtarma

Kurtarma kodu yüksek entropili olduğu için Argon2id gerekmez; doğrudan HKDF ile iki anahtar türetilir:

```
kurtarma kodu (16 B) ──HKDF-SHA256(info="keyra-recovery-auth-v1")──▶ kurtarma kimlik anahtarı
kurtarma kodu (16 B) ──HKDF-SHA256(info="keyra-recovery-wrap-v1")──▶ kurtarma sarma anahtarı
```

- **Sunucuda saklananlar:** Kurtarma sarma anahtarıyla sarılmış kasa anahtarı (`recoveryWrappedVaultKey`) ve kurtarma kimlik anahtarının özeti.
- **Kurtarma akışı:**
  1. Kullanıcı e-postasına gelen 6 haneli kodu girer.
  2. Kitteki kurtarma kodunu girer. İstemci kurtarma kimlik anahtarını sunucuya gönderir; sunucu özetiyle karşılaştırır.
  3. Sunucu `recoveryWrappedVaultKey` değerini döner. İstemci kasa anahtarını açar, yeni ana parolayla yeniden sarar, yeni bir kurtarma kodu üretir ve ikisini de sunucuya yazar.
- **Kurtarmanın sonuçları:**
  - Tüm oturumlar kapanır, eski kurtarma kodu geçersiz olur.
  - Yeni kit kullanıcıya gösterilip indirtilir.
  - Kurtarma işlemi TOTP adımını atlar ve 2FA'yı kapatır; kullanıcı isterse yeniden açar. Böylece 2FA cihazını kaybeden kullanıcı da kitle hesabına döner.
- **Yalnızca e-posta yetmez:** E-postası ele geçirilen biri kit olmadan parolayı sıfırlayamaz, 2FA'yı kapatamaz, hesabı anında silemez.
- **Kit de kaybolursa:** Veri kurtarılamaz. Kullanıcı e-posta koduyla bir silme talebi açar. Talep **7 gün** bekler; talep anında ve silmeden bir gün önce e-posta gider. Bu sürede ana parolayla giriş yapılırsa talep iptal olur. Süre dolunca hesap silinir ve aynı e-postayla yeniden açılabilir. Bu durum kayıt sırasında açıkça söylenir. *(Claude'un kararı: "e-posta ile silinebilir" ve "yalnızca e-posta yetmez" kurallarını uzlaştırır.)*
- **Normal parola değişimi:** Eski ana parola ile yapılır. Diğer cihazlardaki oturumlar kapanır; onlar yeni parolayla yeniden giriş yapar. Kurtarma kodu değişmez.
- **Kit yenileme:** Kullanıcı ayarlardan yeni bir kurtarma kiti üretebilir; eskisi geçersiz olur.

#### Kayıt şifrelemesi

- **Kayıt yapısı:** Her kayıt `{ id, type, revision, deleted, ciphertext, nonce }` alanlarına sahiptir. `type` değeri `item | folder | collection | subscription | prefs` olabilir.
- **Şifreleme:** XChaCha20-Poly1305 kullanılır; her kayıtta 24 baytlık rastgele bir nonce üretilir. İlişkili veri (AAD) `"keyra-rec-v1|" + type + "|" + id` olur. Bu sayede bir kaydın şifreli metni başka bir kaydın yerine geçirilemez.
- **Düz içerik:** Mevcut `VaultData` parçalarının JSON halidir. Çöp kutusundaki öğeler `deletedAt` alanı taşıyan `item` kayıtlarıdır.
- **`prefs` kaydı:** Hesap başına tek bir kayıttır. Kategorileri, ihlal sonuçlarını ve cihazdan bağımsız ayarları (para birimi, kurlar, tarih biçimi, bildirim tercihleri, pano temizleme süresi) taşır.
- **Cihaza özel ayarlar:** Tepsiye küçültme, kısayol, otomatik yedek klasörü, tarayıcı entegrasyonu, otomatik güncelleme, tema ve yazı tipi senkronize edilmez, cihazda kalır.
- **Sunucunun görebildiği:** Yalnızca kaydın türü, kimliği, revizyonu, silinme işareti ve boyutu. Öğe türü (giriş, kart, …) şifreli içeriğin içindedir.
- **Paylaşıma hazırlık:** Her kayıt ileride kendi anahtarına geçebilsin diye kayıt şemasında boş bırakılabilen bir `keyId` alanı bulunur. Bu aşamada her zaman boştur ve kasa anahtarı kullanılır.

#### Senkronizasyon

- **Sürüm sayacı:** Sunucu her hesap için artan bir `seq` tutar. Her yazma, kaydı yeni `seq` değeriyle damgalar.
- **Çekme:** `GET /v1/sync?since=<seq>` o noktadan sonra değişen kayıtları ve yeni `seq` değerini döner. Silinen kayıtlar `deleted: true` olarak gelir.
- **İtme:** `POST /v1/sync` istemcinin değişikliklerini, her biri için istemcinin bildiği `baseRevision` ile gönderir.
  - Sunucudaki revizyon eşleşirse yazma kabul edilir.
  - Eşleşmezse o kayıt reddedilir ve sunucudaki güncel hali döner.
- **Çakışma çözümü (istemcide):** İstemci iki sürümün şifresini çözer ve içerideki `updatedAt` alanını karşılaştırır; yenisi kazanır.
  - Kaybeden bir giriş kaydının farklı parolası varsa, o parola kazananın `passwordHistory` listesine eklenir. Böylece hiçbir parola sessizce kaybolmaz.
  - Diğer kayıtlarda kaybeden sürüm atılır.
- **Ne zaman senkronize olur:** Uygulama açılırken, kilit açılınca, pencere odağa gelince, her kayıttan sonra (gecikmeli) ve odaktayken 60 saniyede bir.
- **Silme ve düzenleme çakışırsa:** Bir cihaz kaydı silerken diğeri düzenlediyse düzenleme kazanır ve kayıt geri gelir. Bu kural "hiçbir öğe sessizce kaybolmaz" ilkesi için konmuştur.
- **Zaman damgaları:** Klasör, koleksiyon ve `prefs` kayıtlarının düz içeriğine de `updatedAt` eklenir; çakışma kuralı hepsinde aynıdır.
- **Toplu gönderim:** İtme istekleri 4,5 MB sınırının altında kalacak şekilde parçalara bölünür.
- **Senkronize olmayan alanlar:** `notified`, `lastAutoBackup` ve `ratesUpdatedAt` cihaza özeldir ve yerel önbellekte kalır.
- **Silme işaretleri:** Silinen kayıtlar 90 gün tutulur, sonra temizlenir. 90 günden uzun süre senkronize olmamış bir cihaz tam yeniden eşitleme yapar.

#### Hesap ve oturumlar

- **Kayıt:** E-posta adresine 6 haneli bir doğrulama kodu gider. Kod doğrulanmadan hesap oluşmaz.
- **Giriş:** `POST /v1/auth/prelogin` ile tuz alınır, ardından `POST /v1/auth/login` ile `authKey` gönderilir. 2FA açıksa ikinci adım TOTP kodudur.
- **Oturum anahtarları:** Kısa ömürlü erişim jetonu (15 dk) ve uzun ömürlü yenileme jetonu (30 gün). Yenileme jetonu her kullanımda değişir ve sunucuda özet olarak saklanır. Her cihaz ayrı bir oturumdur.
- **Cihazlar:** Kullanıcı ayarlarda bağlı cihazları görüp oturumlarını kapatabilir.
- **Hesap silme:** `authKey` ve e-posta koduyla anında yapılır; yalnızca e-posta koduyla 7 günlük bekleme ile yapılır (bkz. Kurtarma). Silme tüm kayıtları, ekleri ve oturumları kaldırır.
- **Veri dışa aktarma:** İstemcide yapılır (mevcut yedek/dışa aktarma akışı).
- **İstek sınırlama:** Ön-giriş, giriş, kayıt ve kod doğrulama uç noktalarında IP ve e-posta başına uygulanır.

#### Ekler

- **Şifreleme:** Her ek kendine ait rastgele bir anahtarla istemcide şifrelenir. Bu anahtar, ait olduğu öğenin şifreli kaydı içinde saklanır.
- **Depolama:** Sunucu yalnızca opak blob'ları ve boyutlarını bilir. Kota kontrolü sunucuda yapılır (100 MB).
- **Depolama soyutlaması:** Vercel'de Vercel Blob kullanılır; istemci, sunucunun verdiği kısa ömürlü yükleme izniyle doğrudan yükler, böylece 4,5 MB sınırı aşılır. Docker'da yerel disk kullanılır.
- **Sahipsiz ekler:** Öğesi kalıcı olarak silinen eklerin blob'ları sunucuda periyodik olarak temizlenir.
- **Mevcut uyumluluk:** Masaüstünün bugünkü ek dosya formatıyla uyumluluk korunur. Gerekirse hesaba geçişte ekler yeni formata dönüştürülür.

#### Sunucu

- **Yığın:** Hono, TypeScript ve PostgreSQL. Göçler için Drizzle kullanılır. API sürümlü (`/v1`) ve tarifi OpenAPI ile yazılı.
- **Vercel'de:** Neon Postgres, Vercel Blob, istek sınırlama için Upstash Redis. E-posta için Resend.
- **Docker'da:** Postgres, yerel disk, bellek/Postgres tabanlı istek sınırlama, SMTP ya da Resend. TLS için Caddy.
- **Depo:** Yeni bir `keyra-server` deposu. İçinde `protocol/` (protokol belgesi ve test vektörleri JSON dosyası) bulunur. Masaüstü, Android ve iOS istemcileri bu vektörlerle test edilir.
- **Loglar:** İstek gövdesi loglanmaz. IP ve e-posta logları en fazla 30 gün tutulur.
- **Yasal metinler:** Gizlilik politikası ve kullanım şartları (TR/EN) sitede yayınlanır; kayıt ekranından bağlantı verilir.

#### Masaüstü uygulaması

- **Ayarlar:** Yeni bir "Hesap" bölümü eklenir: hesap oluştur / giriş yap / hesaba bağla, cihazlar, 2FA, kurtarma kiti, çıkış.
- **Kilit ekranı:** İlk açılışta "Yerel kasa oluştur" ile "Hesapla giriş yap" arasında seçim yapılır. Mevcut yerel kasa kullanıcıları hiçbir şey yapmadan aynen devam eder.
- **Mevcut bir hesaba katılma:** Yerel kasası olan bir cihaz zaten var olan bir hesaba giriş yaparsa kullanıcıya sorulur: "Bu bilgisayardaki kasayı hesaba aktar" ya da "Yerel kasayı bırak". Aktarmada öğeler, abonelikler ve koleksiyonlar yeni kimliklerle eklenir; aynı adlı klasörler ve koleksiyonlar birleştirilir; `prefs` kaydında hesaptaki ayarlar kazanır. Hiçbir öğe silinmez; en kötü durumda kopyalar oluşur. Yerel dosya, aktarım başarıyla bitene kadar silinmez. *(Claude'un kararı.)*
- **Çıkış:** Gönderilmemiş değişiklik varsa çıkış engellenir ve önce senkronizasyon istenir (çevrimdışıysa kullanıcı uyarılır, isterse değişiklikleri dışa aktarabilir). Çıkışta yerel önbellek ve ekleri silinir. Hesaplı moddan yerel moda dönmek isteyen önce kasayı dışa aktarır, çıkış yapar ve dışa aktarılan dosyayla yerel kasa açar. Masaüstünden hesap silme de aynı şekilde yerel önbelleği siler. *(Claude'un kararı.)*
- **Hesaba bağla:** Kayıt sırasında yerel kasanın tüm parçaları kayıtlara bölünüp yüklenir. Başarıyla bitene kadar yerel dosya silinmez.
- **Yerel önbellek:** Hesaplı modda yerel şifreli dosya çevrimdışı önbellek olarak kalır. Senkronizasyon durumu sidebar altındaki satırda gösterilir: "Senkronize edildi 2 dk önce", çevrimdışı, hata. Üst çubuktaki yenile düğmesi gerçek senkronizasyonu tetikler.
- **Windows Hello:** Hesaplı modda da yerel önbelleğin kilidini açmak için çalışmaya devam eder.
- **Tarayıcı eklentisi köprüsü ve otomatik yazma:** Değişmez.
- **Buy Me a Coffee:** Ayarlarda ve "Hakkında" bölümünde bir "Kahve ısmarla" bağlantısı bulunur.

## Uygulayıcıya bırakılanlar

- Hono yönlendirme yapısı, veritabanı şeması ve indeks ayrıntıları, Drizzle göç düzeni.
- Senkronizasyon motorunun masaüstünde TypeScript'te mi Rust'ta mı duracağı. Şifreleme Rust'ta kalmalı; kayıt bölme ve birleştirme uygun görülen tarafta olabilir.
- Hesaplı modda yerel önbellek dosyasının hangi anahtarla şifreleneceği (kasa anahtarı ya da ondan türetilmiş bir anahtar). Mevcut yerel moddan ayırt edilebilir bir dosya sürümü kullanılmalı.
- E-posta şablonları, kurtarma kiti PDF'inin görünümü.
- Sunucu tarafı Argon2id parametreleri (Vercel fonksiyon süresi ve belleğine sığacak şekilde).
- Test stratejisi. Asgari olarak: protokol test vektörleri (kurtarma türetmeleri dahil), çakışma birleştirme testleri, hesaba geçiş ve mevcut hesaba aktarma testleri, kullanıcı tespiti testi, kurtarma akışı testi.
