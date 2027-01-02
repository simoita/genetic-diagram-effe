# Cascade Bridge — ponte tra Diagramma Cascata e Fusion 360

Add-in Fusion 360 che collega direttamente il diagramma condiviso all'app web.

- si collega da solo al **documento Supabase** dell'app, senza file JSON da caricare (merge per campo e controllo di versione);
- in alternativa carica il file **`cascade_fusion_bridge.json`** esportato dall'app;
- crea e aggiorna i **parametri utente** di Fusion;
- **rinomina i parametri** in Fusion: Fusion aggiorna da solo tutte le espressioni e le feature che li usano;
- legge i valori da Fusion e li riscrive nel diagramma (cloud o file);
- collega i **file delle varianti** e li inserisce nel modello (STEP, IGES, SAT, SMT, F3D, DXF);
- collega il **modello Fusion attivo** alla parte del diagramma: nomi sincronizzati e dati del modello (parametri, corpi, dimensioni, volume, massa, materiali) salvati sulla parte;
- esporta un CSV con tutte le varianti e i loro 5 parametri, e un CSV con i dati Fusion;
- **invia il modello Fusion attivo in STEP al cloud di Baricentro** (scheda **Baricentro**) a ogni salvataggio in Fusion, anche per i file non collegati al diagramma (se la parte è collegata, lo STEP va sulla parte giusta).

## File sul sito

Tutti i file dell'add-in sono scaricabili dal sito dell'app
(https://simoita.github.io/genetic-diagram-effe/), anche dal riquadro
**Fusion 360** dell'app:

- `fusion360/installa_addin.bat` — installazione automatica per Windows;
- `fusion360/CascadeBridge.zip` — tutti i file dell'add-in in un solo file;
- `fusion360/CascadeBridge/CascadeBridge.py` — codice dell'add-in;
- `fusion360/CascadeBridge/CascadeBridge.manifest` — descrizione dell'add-in;
- `fusion360/CascadeBridge/palette/index.html` — interfaccia della palette;
- `fusion360/README.md` — queste istruzioni.

## Installazione (Windows, un clic)

1. Chiudi Fusion 360.
2. Scarica `installa_addin.bat` dal sito e aprilo con doppio clic.
   Il file scarica da solo i file dell'add-in dal sito e li copia in
   `%APPDATA%\Autodesk\Autodesk Fusion 360\API\AddIns\CascadeBridge`.
3. Apri Fusion 360 → **Strumenti → Add-in → Script e Add-in** → scheda **Add-in**.
4. Seleziona **CascadeBridge** e premi **Run**.
5. Nella scheda **Utilità**, pannello **Add-Ins**, compare il pulsante con icona **Cascade Bridge**.

Installazione su macOS: scarica `CascadeBridge.zip`, estrai la cartella
`CascadeBridge` e copiala in
`~/Library/Application Support/Autodesk/Autodesk Fusion 360/API/AddIns/`.

La cartella deve contenere direttamente `CascadeBridge.py`, `CascadeBridge.manifest`
e `palette\index.html`. Fusion non accetta il solo file `.py`: installa la cartella
`CascadeBridge`, non la cartella `fusion360` che la contiene.

## Primo collegamento

Non serve nessun file JSON: l'add-in contiene già la configurazione pubblica del
diagramma condiviso e si collega da solo al cloud appena apri la palette.

Se la palette non si collega, premi **Collegati al cloud** nella scheda
**Parametri**. Il file ponte `cascade_fusion_bridge.json` (**Carica JSON** nella
palette) resta solo come alternativa facoltativa se il cloud non è raggiungibile.

La chiave publishable/anon è pubblica per definizione; **non** usare mai la
`service_role`.

## Uso

- **Pagina / Parte**: scegli la pagina e la variante da applicare al modello. Il selettore della parte mostra fase, zona e nome del file, con ricerca per nome, fase o zona; le parti senza nome non compaiono nell'elenco finché non ricevono un nome nel diagramma. Accanto alla parte selezionata e in ogni voce dell'elenco compaiono le etichette **Collegato a Diagramma** e **Collegato a Baricentro**. (Fusion non permette agli add-in di aggiungere etichette nel pannello dati nativo: le etichette sono nella barra laterale di Cascade Bridge, in alto e nel selettore della parte.)
- **Parametri**: i 5 nomi sono globali, i valori sono quelli della variante scelta.
  - **Salva e applica a Fusion**: salva nomi/valori nel diagramma e li applica al modello.
  - **Salva nel diagramma**: scrive solo nel cloud/file ponte.
  - **Solo Fusion**: applica al modello senza toccare il diagramma.
  - **Da Fusion al diagramma**: legge nomi e valori dal modello e li riporta nel diagramma.
  - **Riallinea nomi**: rinomina i parametri Fusion già esistenti senza crearne.
- **Diagramma**: esplora fasi, zone e parti; un clic seleziona la variante.
- **File**: collega il file locale della variante, aprilo o inseriscilo nel modello.
  Nella scheda **Fusion 360** collega il modello attivo alla parte selezionata
  (**Collega modello Fusion attivo**): il nome del documento Fusion e il nome della
  parte restano sincronizzati. Se rinomini la parte nel diagramma, l'add-in rinomina
  il documento Fusion; se rinomini il documento in Fusion, l'add-in aggiorna la parte.
  Quando una parte è collegata, nel diagramma compare l'etichetta **Diagramma** sulla scheda della parte. La palette mostra sempre in alto (barra del file attivo) il file aperto in Fusion con due etichette: **Collegato a Diagramma** / **Non collegato a Diagramma** e **Collegato a Baricentro** / **Non collegato a Baricentro**. All'apertura della palette la parte selezionata segue sempre il file Fusion attivo: se il file è collegato mostra la sua parte, se non è collegato viene suggerita la parte del diagramma con lo stesso nome (e l'add-in non tiene più il collegamento del file precedente). Se scegli una parte con un nome diverso, Fusion chiede conferma e poi rinomina il file. Lo stato si aggiorna da solo quando cambi file in Fusion. Aprendo la scheda **File**, e un secondo dopo l'apertura della palette, l'add-in ricontrolla il file attivo in Fusion e l'elenco di Baricentro. Il pulsante **Cascade Bridge** compare con la sua icona nella scheda **Utilità** di Fusion (pannello Add-Ins). I dati vengono salvati nel cloud solo quando il file Fusion cambia davvero, così il diagramma non mostra aggiornamenti continui inutili.
  Lo stesso file Fusion può restare collegato a più parti: se colleghi un file già collegato a una parte diversa, il collegamento con la parte vecchia non si cancella e il nome del file non cambia.
  Il collegamento è legato allo specifico file Fusion: se fai **Salva con nome**, il
  nuovo file non resta collegato alla parte. Il collegamento resta salvato sul cloud
  anche quando Fusion o il diagramma sono chiusi: riaprendo lo stesso file Fusion la
  sincronizzazione riprende da sola (per i file nel cloud viene riconosciuto l'id del
  file, per i file locali il nome).
  **Sincronizza con Fusion** rilegge nome e dati del modello; **Scollega** toglie il
  collegamento. I dati letti dal modello (parametri utente, corpi, componenti,
  dimensioni, volume, massa, area, materiali) vengono salvati sulla parte e
  compaiono nel dettaglio della parte nell'app web, che li esporta anche in CSV.
  **Esporta dati Fusion CSV** crea un CSV con tutte le parti collegate della pagina.
- **Impostazioni**: unità, rinomina automatica e aggiornamento dal cloud ogni 25 secondi.

### Rinomina globale

Se cambi il nome di un parametro nel diagramma (anche in una parte già esistente),
l'app web aggiorna subito tutte le parti. L'add-in, al successivo aggiornamento o
con **Salva e applica**, rinomina il parametro Fusion. Fusion mantiene il valore e
aggiorna automaticamente ogni espressione che referenzia il vecchio nome.

Anche il contrario funziona: rinomina il parametro in Fusion e premi
**Da Fusion al diagramma**; il nuovo nome viene applicato a tutte le parti del diagramma.

Nota: Fusion non accetta spazi o caratteri speciali nei nomi dei parametri.
L'add-in converte ad esempio `Parametro A` in `Parametro_A` e mostra il nome reale
nella colonna **In Fusion**.

## Baricentro: invio STEP da Fusion

La scheda **Baricentro** della palette carica il modello Fusion attivo nel cloud di Baricentro (Appwrite), così non devi salvare e caricare lo STEP a mano. A ogni salvataggio normale del file in Fusion lo STEP viene inviato in automatico a Baricentro, anche se il file non è collegato al diagramma.

1. Nella palette Cascade Bridge apri **Baricentro**, scrivi la **password** di Baricentro e premi **Salva password e verifica**. Se hai già installato l'add-in Baricentro STEP, Cascade Bridge usa la stessa password senza chiedertela. Il collegamento al progetto Appwrite è già impostato: non serve nessuna chiave API.
2. In Fusion apri il modello: la palette seleziona da sola la parte collegata o, se il file non è ancora collegato, suggerisce la parte con lo stesso nome. Se il nome è diverso, scegli la parte dall'elenco e conferma la rinomina del file Fusion. Poi premi **Collega il file Fusion aperto** nella scheda **File** (oppure **Sincronizza con Fusion**).
3. Al primo **Invia STEP a Baricentro** il file Fusion si collega alla parte del diagramma e alla macchina in Baricentro. Da quel momento, ogni volta che salvi il file in Fusion (Ctrl+S o Salva), lo STEP parte da solo verso Baricentro e aggiorna quella stessa macchina. Il pulsante **Invia STEP a Baricentro** resta per un invio immediato a mano.

L'add-in esporta il Design attivo in STEP, lo carica nel bucket (file privato) e crea una riga in attesa nella tabella `machines` (stato `inbox`) con nome, `partId`, `pageId` e dati del documento Fusion. Baricentro controlla il cloud ogni 2 secondi: la macchina compare con il nome della parte, già collegata alla parte del diagramma. Da lì assegni i materiali e premi **Carica su diagramma**.

Se la macchina esiste già (stessa parte, oppure stesso documento Fusion non ancora legato ad altre parti), l'add-in carica il nuovo STEP e aggiorna la stessa riga (stato `update`): Baricentro sostituisce lo STEP di quella macchina e tiene i materiali già assegnati, le note, la configurazione STEM, i dati aero e le pubblicazioni, senza creare una copia. Vale sia per l'invio automatico al salvataggio sia per il pulsante **Invia STEP a Baricentro**. Quando il file Fusion è collegato a più parti, ogni parte aggiorna la propria macchina senza cambiare il collegamento delle altre. In Fusion, accanto alla parte selezionata, l'etichetta **Collegato a Baricentro** conferma che lo STEP è presente in Baricentro.

In Baricentro il pulsante **Controlla STEP** in alto controlla subito nuovi STEP e STEP aggiornati. Uno STEP aggiornato da Fusion mostra il segnale **Da ricaricare**: dopo aver controllato materiali e baricentro, premi **Ricarica sul diagramma**.

Il file STEP esportato temporaneamente viene cancellato dopo l'invio. Limite: 50 MB per file (Appwrite Free).

## Unità

In Impostazioni scegli l'unità con cui il diagramma esprime i valori (`mm` predefinita).
Il valore viene scritto come espressione con unità (`12.5 mm`), quindi Fusion converte
correttamente anche se il documento usa un'altra unità. Sono accettate anche formule
o riferimenti a parametri esistenti (es. `Larghezza / 2`).

## File e cartella dati

Impostazioni, cache e CSV sono in `C:\Users\<utente>\CascadeBridge`
(macOS: `~/CascadeBridge`). La palette ha **Apri cartella dati**. La password di Baricentro resta in `settings.json` su questo PC: non è pubblica e non va condivisa.

## Problemi comuni

- **La palette non si apre**: verifica che la cartella contenga `palette\index.html`
  e riavvia Fusion dopo l'installazione.
- **Nessun Design attivo**: apri un modello Fusion prima di applicare i parametri.
- **Diagramma non trovato nel cloud**: controlla ID diagramma e che l'app web abbia
  salvato almeno una pagina.
- **Conflitto di sincronizzazione**: l'add-in rilegge e riprova; se persiste, premi
  **Aggiorna** e riapplica.
- **Errore su un parametro**: il nome potrebbe essere già usato da un altro parametro
  del modello. Controlla la colonna **In Fusion** e il messaggio nella palette.

## Add-in Baricentro STEP

Per inviare lo STEP direttamente a Baricentro (massa, peso, baricentro) c'è un
add-in separato, **Baricentro STEP**. Non serve estrarre uno zip: scarica
`installa_baricentro.bat` da
https://simoita.github.io/genetic-diagram-effe/fusion360/installa_baricentro.bat
e aprilo con doppio clic. Il `.bat` scarica i file dell'add-in e li copia in
`%APPDATA%\Autodesk\Autodesk Fusion 360\API\AddIns\BaricentroStep`.

I due add-in convivono: **Cascade Bridge** collega Fusion al diagramma (parametri,
varianti, nomi) e aggiorna lo STEP in Baricentro da solo a ogni salvataggio;
**Baricentro STEP** carica lo STEP in Baricentro e manda anche `partId` e
`pageId` della parte del diagramma collegata al documento Fusion.
