# Laadsturing via Home Assistant (Zaptec)

Deze fork kan een **Zaptec**-laadpaal aansturen via **Home Assistant**, in plaats van een laadplan in te stellen bij
een Zonneplan-laadpaal. Dit staat aan zodra `HA_URL` en `HA_TOKEN` zijn ingevuld. Zonder die twee doet de app wat het
origineel doet.

## Wat het doet

Elke minuut leest de app uit Home Assistant:

- de Zaptec: opladermodus, laadvermogen, energie van deze sessie, en de ID's van lader en installatie;
- de P1-meter: vermogen van het net en terug naar het net;
- de Kia: accupercentage;
- Solcast: de verwachting per half uur (attribuut `detailedForecast`) voor vandaag en morgen.

Daarna zet hij de beschikbare stroom van de Zaptec-installatie met `zaptec.limit_current`. Met 0 A pauzeert de lader.
Wacht de lader op autorisatie (`connected_requesting`) terwijl er geladen moet worden, dan roept de app
`zaptec.authorize_charging` aan. Wordt de auto losgekoppeld, dan krijgt de lader weer de volle stroom, zodat hij ook
zonder de app werkt.

### Auto's

| Auto | Accu | Minimum | Doel |
|---|---|---|---|
| Twingo | 22 kWh | 8 A | altijd 100%. Er is geen accupercentage, dus de app rekent met een lege accu, en de auto stopt zelf als hij vol is |
| Kia Niro | 64,8 kWh | 6 A | percentage met een schuif (standaard 80%). De app stopt zodra `sensor.niro_ev_battery_level` het doel haalt; de laadlimiet in de auto zelf blijft ongewijzigd en Kia Connect werkt het percentage niet elke minuut bij |

### Modi

- **Rustig op zon**: de app middelt het overschot over 5 minuten. Daarbij telt het vermogen dat de auto nu trekt mee.
  - Minder dan 1,5 kW over: pauze.
  - Tussen 1,5 kW en het minimum van de auto: laden op het minimum (6 of 8 A). Het net vult aan.
  - Meer over dan het minimum (4,1 kW bij 6 A, 5,5 kW bij 8 A op 3 fasen): de stroom gaat mee omhoog, tot 13 A.

  De stroom verandert hoogstens eens per 15 minuten, want Zaptec raadt niet vaker aan. Een Zaptec Go van de eerste
  generatie kan niet naar 1 fase schakelen, dus het minimum is altijd 3 × 230 V × 6 A. De optie is alleen te kiezen
  als Solcast voor een komend half uur (rest van vandaag of morgen) minstens 1,5 kW voorspelt; de knop toont die
  piek. Staat de modus al aan zonder zo'n moment, dan laadt de app de goedkoopste kwartieren.
- **Goedkoopst**: de app rekent uit hoeveel kWh er nodig is en kiest de goedkoopste kwartieren tot de "klaar om"-tijd
  (standaard 06:00). De prijzen komen van Zonneplan, dus koppel in Instellingen het Zonneplan-account. Een laadpaal
  van Zonneplan is daarvoor niet nodig. Zonder prijzen laadt de app direct.
- **Direct**: direct op 13 A.
- **Slim**: telt de zon die Solcast vóór de klaar-tijd verwacht (80% van de voorspelling, min 400 W eigen verbruik, alleen half uren vanaf 1,5 kW). Wat dan nog ontbreekt, laadt hij in de goedkoopste kwartieren. Overdag laadt hij op de zon; staat er geen zon, dan is dit hetzelfde als Goedkoopst. Bij weinig zon vult het net aan tot het minimum van de auto; Slim rekent daarom elke minuut uit wat een kWh nu kost (zon tegen de terugleverprijs = kwartierprijs zonder btw min `ENERGY_TAX_EUR`, de rest tegen de kwartierprijs) en wacht als dat duurder is dan het duurste kwartier dat hij anders vóór de klaar-tijd zou gebruiken.
- **Altijd laden onder € …/kWh** (los van de modus): kost het kwartier evenveel of minder, dan laadt hij op vol vermogen, ook voorbij het doel van de Kia. Leeg = uit.
- **Klaar op** (bij Goedkoopst en Slim): kies een latere dag. De prijzen van de dagen erna zijn nog niet bekend; de app plant alleen wat de latere uren (voor de helft gerekend) niet kunnen dragen en wacht verder op nieuwe prijzen (rond 13:00). Geldt voor deze keer aansluiten.
- **Direct**: met de schuif kies je de laadstroom (vanaf het minimum van de auto tot `CHARGER_MAX_CURRENT`). Na loskoppelen of een andere modus staat hij weer op vol.
- **Uit**: laden stopt (0 A). Geldt voor deze keer aansluiten; bij de volgende keer aansluiten staat de app weer op Goedkoopst.

Bij het insteken krijgt elke telefoon een melding met de auto en de modus van de vorige keer. Tik erop om iets te
wijzigen.

## Instellingen

Verplicht:

| Variabele | Voorbeeld |
|---|---|
| `HA_URL` | `http://192.168.2.46:8123` |
| `HA_TOKEN` | lang geldig toegangstoken uit je HA-profiel (Beveiliging) |

Optioneel, met de standaardwaarden:

| Variabele | Standaard |
|---|---|
| `HA_ENTITY_CHARGER` | `binary_sensor.zaptec_lader_charger` (attributen `id` en `installation_id`) |
| `HA_ENTITY_CHARGER_MODE` | `sensor.zaptec_lader_opladermodus` |
| `HA_ENTITY_CHARGE_POWER` | `sensor.zaptec_lader_laadvermogen` (W) |
| `HA_ENTITY_SESSION_ENERGY` | `sensor.zaptec_lader_totale_laadsessie` (kWh) |
| `HA_ENTITY_GRID_IMPORT` | `sensor.electricity_meter_energieverbruik` (kW) |
| `HA_ENTITY_GRID_EXPORT` | `sensor.electricity_meter_energieproductie` (kW) |
| `HA_ENTITY_FORECAST_TODAY` | `sensor.solcast_pv_forecast_voorspelling_vandaag` (attribuut `detailedForecast`) |
| `HA_ENTITY_FORECAST_TOMORROW` | `sensor.solcast_pv_forecast_voorspelling_morgen` (attribuut `detailedForecast`) |
| `KIA_SOC_ENTITY` | `sensor.niro_ev_battery_level` |
| `HA_ENTITY_RESUME_BUTTON` | `button.zaptec_lader_hervat_het_opladen` (ingedrukt als de lader op "klaar" staat na een pauze of een nieuwe keuze) |
| `CHARGER_MAX_CURRENT` | `13` |
| `CHARGER_PHASES` / `GRID_VOLTAGE` | `3` / `230` |
| `CHARGE_EFFICIENCY` | `0.9` |
| `SOLAR_START_W` | `1500` |
| `SOLAR_MIN_PEAK_KW` | `1.5` |
| `SOLAR_UPDATE_MINUTES` | `15` |
| `DEFAULT_READY_TIME` | `06:00` |
| `KIA_DEFAULT_TARGET` | `80` |
| `TWINGO_BATTERY_KWH` / `TWINGO_MIN_CURRENT` / `TWINGO_MAX_CURRENT` / `TWINGO_NAME` | `22` / `8` / `8` / `Twingo` |
| `KIA_BATTERY_KWH` / `KIA_MIN_CURRENT` / `KIA_MAX_CURRENT` / `KIA_NAME` | `64.8` / `6` / `CHARGER_MAX_CURRENT` / `Kia Niro` |
| `QUIET_FROM_HOUR` / `QUIET_UNTIL_HOUR` | `22` / `6` (geen melding "laden gestart" in die uren) |
| `ENERGY_TAX_EUR` / `VAT_PCT` | `0.09161` / `21` (energiebelasting 2026 excl. btw; teruggeleverde zon levert kwartierprijs / 1,21 min dit op) |
| `HOUSE_BASE_LOAD_W` / `SOLAR_FORECAST_FACTOR` | `400` / `0.8` (Slim: eigen verbruik van het huis, en welk deel van de Solcast-voorspelling meetelt) |
| `TAPER_FROM_PCT` / `TAPER_FACTOR` | `80` / `2` (boven 80% telt elke kWh bij de planning dubbel, omdat de auto daar langzamer laadt) |

De Kia geeft zijn percentage via de Kia-cloud vaak laat door. De app neemt daarom het laatste percentage van de Kia en telt de kWh erbij die de Zaptec sindsdien geladen heeft (≈ in de app). Zodra de Kia een nieuw percentage stuurt, rekent de app vanaf dat getal verder. Het doelpercentage wordt ook op die schatting bewaakt.

De Twingo heeft geen koppeling in Home Assistant. In de app zet je met de schuif "Twingo staat nu op …%" hoe vol hij is.
De app telt daarna de geladen kWh van de Zaptec erbij en toont de geschatte stand met ≈. Zonder invoer rekent hij met `TWINGO_DEFAULT_SOC` (10%).

## Kosten

Per keer aansluiten telt de app de geladen kWh: het deel dat de zon dekte (wat de auto trekt min wat van het net komt) telt tegen de terugleverprijs, de rest tegen de kwartierprijs van Zonneplan (incl. belasting). "Bespaard" vergelijkt met direct op vol vermogen laden vanaf het aansluiten. Na loskoppelen komt de sessie in het overzicht (laatste 50) en in de teller "Totaal bespaard" (blijft altijd staan).

## Auto herkennen

Na het aansluiten kijkt de app naar `KIA_PLUG_ENTITY` (standaard `binary_sensor.niro_ev_battery_plug`, de stekker-sensor van de Kia-integratie). Gaat die aan, dan is het de Kia. Meldt de Kia binnen `CAR_DETECT_WAIT_MINUTES` (2) niets, dan is het de Twingo. Een late melding van de Kia zet het binnen `CAR_DETECT_CORRECT_MINUTES` (30) nog recht, met een pushbericht. Een oude "aan" van voor het vorige loskoppelen telt niet. Staat de Kia volgens `KIA_LOCATION_ENTITY` (standaard `device_tracker.niro_location`) niet thuis, dan hangt zijn kabel ergens anders en telt hij niet. Zegt de stekker-sensor niets (`unknown`) terwijl de Kia thuis is, dan kiest de app niet zelf en blijft de laatst gekozen auto staan. Kies je zelf een auto, dan blijft die staan. Uitzetten: `AUTO_DETECT_CAR=false`.

## Meldingen

- **Aangesloten:** met knoppen voor de andere laadkeuzes (Direct laden, Goedkoopst, Op zon als er genoeg zon voorspeld is).
  Een knop stuurt de keuze meteen door; de telefoon bevestigt met een melding "Laadkeuze". Knoppen werken op Android
  (Chrome, meestal 2 zichtbaar); op een iPhone opent een tik de app. De knoppen werken alleen zolang de auto aangesloten is.
- **Laden gestart:** één keer per keer aansluiten, niet tussen 22:00 en 06:00.
- **Klaar:** als de Kia zijn doel haalt, of als de auto zelf stopt met laden (vol), met de geladen kWh.

**Ontwikkelen naast de echte installatie:** zet `POLLING_ENABLED=false`. De app leest Home Assistant dan wel uit,
maar verandert nooit iets aan de lader. In de log staat dan "dry run: would set … A".

**Let op:** zet in Home Assistant automatiseringen uit die zelf de stroom van de Zaptec zetten, zoals "Zaptec lader
naar 13A". Anders werken ze tegen de app in.

## Op de Pi

Zie [`deploy/pi-homeassistant`](../deploy/pi-homeassistant): het image wordt op de Pi gebouwd uit deze checkout en
luistert op `127.0.0.1:8081`, achter de bestaande Cloudflare Tunnel.

```bash
git clone https://github.com/bas-010101/zonneplan-charger-app.git ~/laadapp
cd ~/laadapp/deploy/pi-homeassistant
cp .env.example .env   # vul HOUSEHOLD_API_KEY en HA_TOKEN in
mkdir -p data
docker compose up -d --build
```

Bijwerken: `git pull && docker compose up -d --build`.
