'use strict';
// Wren IT: setting up a shared tablet so it does one job. Written down once; ticked per device. These are the steps an ordinary Android
// tablet can take tonight without any outside account. Sources: Android app pinning, support.google.com/android/answer/9455138.
module.exports = {
  tablet: [
    { id: 'reset', title: 'Start clean', how: 'Factory reset it. Don’t sign in with anyone’s own Google account.' },
    { id: 'account', title: 'Use the nursery’s own account', how: 'Sign in with the shared tablet account, or skip the account if only Wren is needed.' },
    { id: 'updates', title: 'Update it', how: 'Settings, System, System update. Then turn on automatic updates in the Play Store.' },
    { id: 'pin', title: 'Set a screen lock', how: 'A six-digit PIN that is not a staff PIN. Lock after 5 minutes.' },
    { id: 'wifi', title: 'Join the right Wi-Fi', how: 'The staff Wi-Fi only, never the guest one. Turn off “randomise MAC” for this network so Wren IT can recognise the tablet.' },
    { id: 'wren', title: 'Put Wren on the home screen', how: 'Open Wren in Chrome, tap the menu, then Add to Home screen.' },
    { id: 'key', title: 'Give it a Wren key', how: 'A manager signs in on the tablet and sets it up. It then appears under Set-up tablets.' },
    { id: 'pinning', title: 'Pin Wren to the screen', how: 'Settings, Security, App pinning: on, and “ask for PIN before unpinning”: on. Open Wren, open recent apps, tap its icon, tap Pin.' },
    { id: 'notifications', title: 'Hide what the lock screen shows', how: 'Settings, Notifications, Notifications on lock screen: don’t show.' },
    { id: 'find', title: 'Turn on Find My Device', how: 'So it can be rung, found and wiped from the shared account.' },
    { id: 'label', title: 'Label it', how: 'Stick the Wren IT number and the room on the back.' },
  ],
  phone: [
    { id: 'own', title: 'Whose is it?', how: 'A staff member’s own phone stays theirs: Wren never controls it. Note it only if it is used for Wren.' },
    { id: 'pin', title: 'Screen lock on', how: 'PIN, fingerprint or face.' },
    { id: 'updates', title: 'Up to date', how: 'No more than one major Android or iOS version behind.' },
    { id: 'second', title: 'Second step on', how: 'The authenticator app is on this phone and backed up.' },
  ],
  computer: [
    { id: 'updates', title: 'Updates are automatic', how: 'Windows Update on, restart at night.' },
    { id: 'accounts', title: 'Everyone has their own login', how: 'No shared administrator account.' },
    { id: 'disk', title: 'Disk encrypted', how: 'BitLocker or device encryption on; recovery key kept in the office safe.' },
    { id: 'lock', title: 'Locks by itself', how: 'After 5 minutes.' },
    { id: 'key', title: 'Give it a Wren key', how: 'So it can open Wren in the building.' },
  ],
};
