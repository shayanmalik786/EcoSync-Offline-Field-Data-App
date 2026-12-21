# CEP 2 video: narration script (2 min 26 s)

Play `CEP2_EcoSync_Demo_silent.mp4` and read each part when its time comes. Speak calmly; the captions on screen help you.

| Time | What is on screen | What you say |
|---|---|---|
| 0:00 | Title slide | "Assalam-o-Alaikum. I am Shayan Malik, roll number CS-23053. This is my CEP 2: EcoSync, an offline-first field data collection app for environmental researchers." |
| 0:08 | How it works slide | "Researchers work in remote areas with no internet. So the app is saved in the browser by a service worker, all data is stored on the device in IndexedDB, it syncs automatically when the internet returns, and offline edits by different researchers are merged without losing data." |
| 0:20 | Login, user dashboard | "This is the researcher, or user, dashboard. Ali logs in once while online. He can see his records, changes waiting to sync, storage used on the device, and charts by sample type and by day." |
| 0:28 | Regional datasets | "Below are the shared regional datasets: Thar Desert, Indus Delta and Margalla Hills, collected by the whole team." |
| 0:34 | OFFLINE, reload | "Now I switch the internet off and reload. The app still opens, because the service worker serves it from the cache." |
| 0:42 | New record form | "While offline I create a water sample: site, pH, temperature and turbidity. I capture a GPS location and a GPS track log of the walk." |
| 0:48 | Photo added | "I add a photo. It is compressed and stored on the device itself, and I add an observation." |
| 0:56 | NOT SYNCED | "The record is saved on the device and marked NOT SYNCED, with one change waiting in the outbox." |
| 1:00 | Back online | "Now the internet is back. The app syncs automatically: first the photo is uploaded and checked with a SHA-256 hash, then the changes are pushed and other researchers' changes are pulled." |
| 1:08 | Sara's tablet | "On a second tablet, researcher Sara receives Ali's record, including the photo." |
| 1:16 | Both offline, edits | "Now the hard case: both researchers go offline and edit the same record. Ali changes pH to 7.1 and adds notes. Sara changes pH to 6.2 and temperature to 29.5." |
| 1:28 | Merged + notice | "When they come back online, the edits are merged field by field. Ali's notes and Sara's temperature are both kept. For pH, the newer edit wins, using hybrid logical clocks, and Ali gets a notice that his value was replaced." |
| 1:36 | Merged record | "Both tablets now hold exactly the same data." |
| 1:44 | Admin dashboard | "This is the admin dashboard on the central server, with analytics: total records, photos, observations, GPS points, records per day and by sample type." |
| 1:52 | Map, researchers | "Here are the sample locations with GPS tracks, records by each researcher, and sync activity per day." |
| 1:56 | Region table | "And per-region analytics: average pH, average temperature and species seen." |
| 2:00 | Conflict row, restore | "The pH conflict is listed here. The admin can keep the newer value or restore the overwritten one. I restore Ali's value. It is sent as a new edit, so every device receives it." |
| 2:08 | Devices | "The admin can also monitor devices and every sync session." |
| 2:12 | Ali's tablet, pH 7.1 | "And Ali's tablet now shows pH 7.1 again." |
| 2:17 | Verified slide | "The project is verified by 14 automated tests, including a real-browser test of offline use and conflicts. Thank you." |

## How to record your voice on the video (Windows, free)

**Option A: Xbox Game Bar (already in Windows)**
1. Open the video in the Films & TV / Media Player app and make it full screen.
2. Press **Win + G**, turn the microphone on, then press **Win + Alt + R** to start recording.
3. Play the video and read the script. Press **Win + Alt + R** again to stop. The file is saved in Videos > Captures.

**Option B: Clipchamp or CapCut (more control)**
Import the video, use **Record audio / Voiceover**, speak while it plays, then export as 1080p MP4.

Keep it under 3 minutes (this video is 2:26). The first frame already shows the CEP title, your name and roll number.
