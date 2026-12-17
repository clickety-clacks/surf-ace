// Synchronized with ../browser-keys.json (verified by src/outbound.test.ts).
export type BrowserKeySpec = {
  readonly key?: string;
  readonly code: string;
  readonly keyCode: number;
  readonly text?: string;
  readonly shift?: boolean;
};

export const BROWSER_KEYS: Readonly<Record<string, BrowserKeySpec>> = {
  "0": {
    "code": "Digit0",
    "keyCode": 48,
    "text": "0"
  },
  "1": {
    "code": "Digit1",
    "keyCode": 49,
    "text": "1"
  },
  "2": {
    "code": "Digit2",
    "keyCode": 50,
    "text": "2"
  },
  "3": {
    "code": "Digit3",
    "keyCode": 51,
    "text": "3"
  },
  "4": {
    "code": "Digit4",
    "keyCode": 52,
    "text": "4"
  },
  "5": {
    "code": "Digit5",
    "keyCode": 53,
    "text": "5"
  },
  "6": {
    "code": "Digit6",
    "keyCode": 54,
    "text": "6"
  },
  "7": {
    "code": "Digit7",
    "keyCode": 55,
    "text": "7"
  },
  "8": {
    "code": "Digit8",
    "keyCode": 56,
    "text": "8"
  },
  "9": {
    "code": "Digit9",
    "keyCode": 57,
    "text": "9"
  },
  " ": {
    "code": "Space",
    "keyCode": 32,
    "text": " "
  },
  "!": {
    "code": "Digit1",
    "keyCode": 49,
    "text": "!",
    "shift": true
  },
  "@": {
    "code": "Digit2",
    "keyCode": 50,
    "text": "@",
    "shift": true
  },
  "#": {
    "code": "Digit3",
    "keyCode": 51,
    "text": "#",
    "shift": true
  },
  "$": {
    "code": "Digit4",
    "keyCode": 52,
    "text": "$",
    "shift": true
  },
  "%": {
    "code": "Digit5",
    "keyCode": 53,
    "text": "%",
    "shift": true
  },
  "^": {
    "code": "Digit6",
    "keyCode": 54,
    "text": "^",
    "shift": true
  },
  "&": {
    "code": "Digit7",
    "keyCode": 55,
    "text": "&",
    "shift": true
  },
  "*": {
    "code": "Digit8",
    "keyCode": 56,
    "text": "*",
    "shift": true
  },
  "(": {
    "code": "Digit9",
    "keyCode": 57,
    "text": "(",
    "shift": true
  },
  ")": {
    "code": "Digit0",
    "keyCode": 48,
    "text": ")",
    "shift": true
  },
  "a": {
    "code": "KeyA",
    "keyCode": 65,
    "text": "a"
  },
  "A": {
    "code": "KeyA",
    "keyCode": 65,
    "text": "A",
    "shift": true
  },
  "b": {
    "code": "KeyB",
    "keyCode": 66,
    "text": "b"
  },
  "B": {
    "code": "KeyB",
    "keyCode": 66,
    "text": "B",
    "shift": true
  },
  "c": {
    "code": "KeyC",
    "keyCode": 67,
    "text": "c"
  },
  "C": {
    "code": "KeyC",
    "keyCode": 67,
    "text": "C",
    "shift": true
  },
  "d": {
    "code": "KeyD",
    "keyCode": 68,
    "text": "d"
  },
  "D": {
    "code": "KeyD",
    "keyCode": 68,
    "text": "D",
    "shift": true
  },
  "e": {
    "code": "KeyE",
    "keyCode": 69,
    "text": "e"
  },
  "E": {
    "code": "KeyE",
    "keyCode": 69,
    "text": "E",
    "shift": true
  },
  "f": {
    "code": "KeyF",
    "keyCode": 70,
    "text": "f"
  },
  "F": {
    "code": "KeyF",
    "keyCode": 70,
    "text": "F",
    "shift": true
  },
  "g": {
    "code": "KeyG",
    "keyCode": 71,
    "text": "g"
  },
  "G": {
    "code": "KeyG",
    "keyCode": 71,
    "text": "G",
    "shift": true
  },
  "h": {
    "code": "KeyH",
    "keyCode": 72,
    "text": "h"
  },
  "H": {
    "code": "KeyH",
    "keyCode": 72,
    "text": "H",
    "shift": true
  },
  "i": {
    "code": "KeyI",
    "keyCode": 73,
    "text": "i"
  },
  "I": {
    "code": "KeyI",
    "keyCode": 73,
    "text": "I",
    "shift": true
  },
  "j": {
    "code": "KeyJ",
    "keyCode": 74,
    "text": "j"
  },
  "J": {
    "code": "KeyJ",
    "keyCode": 74,
    "text": "J",
    "shift": true
  },
  "k": {
    "code": "KeyK",
    "keyCode": 75,
    "text": "k"
  },
  "K": {
    "code": "KeyK",
    "keyCode": 75,
    "text": "K",
    "shift": true
  },
  "l": {
    "code": "KeyL",
    "keyCode": 76,
    "text": "l"
  },
  "L": {
    "code": "KeyL",
    "keyCode": 76,
    "text": "L",
    "shift": true
  },
  "m": {
    "code": "KeyM",
    "keyCode": 77,
    "text": "m"
  },
  "M": {
    "code": "KeyM",
    "keyCode": 77,
    "text": "M",
    "shift": true
  },
  "n": {
    "code": "KeyN",
    "keyCode": 78,
    "text": "n"
  },
  "N": {
    "code": "KeyN",
    "keyCode": 78,
    "text": "N",
    "shift": true
  },
  "o": {
    "code": "KeyO",
    "keyCode": 79,
    "text": "o"
  },
  "O": {
    "code": "KeyO",
    "keyCode": 79,
    "text": "O",
    "shift": true
  },
  "p": {
    "code": "KeyP",
    "keyCode": 80,
    "text": "p"
  },
  "P": {
    "code": "KeyP",
    "keyCode": 80,
    "text": "P",
    "shift": true
  },
  "q": {
    "code": "KeyQ",
    "keyCode": 81,
    "text": "q"
  },
  "Q": {
    "code": "KeyQ",
    "keyCode": 81,
    "text": "Q",
    "shift": true
  },
  "r": {
    "code": "KeyR",
    "keyCode": 82,
    "text": "r"
  },
  "R": {
    "code": "KeyR",
    "keyCode": 82,
    "text": "R",
    "shift": true
  },
  "s": {
    "code": "KeyS",
    "keyCode": 83,
    "text": "s"
  },
  "S": {
    "code": "KeyS",
    "keyCode": 83,
    "text": "S",
    "shift": true
  },
  "t": {
    "code": "KeyT",
    "keyCode": 84,
    "text": "t"
  },
  "T": {
    "code": "KeyT",
    "keyCode": 84,
    "text": "T",
    "shift": true
  },
  "u": {
    "code": "KeyU",
    "keyCode": 85,
    "text": "u"
  },
  "U": {
    "code": "KeyU",
    "keyCode": 85,
    "text": "U",
    "shift": true
  },
  "v": {
    "code": "KeyV",
    "keyCode": 86,
    "text": "v"
  },
  "V": {
    "code": "KeyV",
    "keyCode": 86,
    "text": "V",
    "shift": true
  },
  "w": {
    "code": "KeyW",
    "keyCode": 87,
    "text": "w"
  },
  "W": {
    "code": "KeyW",
    "keyCode": 87,
    "text": "W",
    "shift": true
  },
  "x": {
    "code": "KeyX",
    "keyCode": 88,
    "text": "x"
  },
  "X": {
    "code": "KeyX",
    "keyCode": 88,
    "text": "X",
    "shift": true
  },
  "y": {
    "code": "KeyY",
    "keyCode": 89,
    "text": "y"
  },
  "Y": {
    "code": "KeyY",
    "keyCode": 89,
    "text": "Y",
    "shift": true
  },
  "z": {
    "code": "KeyZ",
    "keyCode": 90,
    "text": "z"
  },
  "Z": {
    "code": "KeyZ",
    "keyCode": 90,
    "text": "Z",
    "shift": true
  },
  "`": {
    "code": "Backquote",
    "keyCode": 192,
    "text": "`"
  },
  "~": {
    "code": "Backquote",
    "keyCode": 192,
    "text": "~",
    "shift": true
  },
  "-": {
    "code": "Minus",
    "keyCode": 189,
    "text": "-"
  },
  "_": {
    "code": "Minus",
    "keyCode": 189,
    "text": "_",
    "shift": true
  },
  "=": {
    "code": "Equal",
    "keyCode": 187,
    "text": "="
  },
  "+": {
    "code": "Equal",
    "keyCode": 187,
    "text": "+",
    "shift": true
  },
  "[": {
    "code": "BracketLeft",
    "keyCode": 219,
    "text": "["
  },
  "{": {
    "code": "BracketLeft",
    "keyCode": 219,
    "text": "{",
    "shift": true
  },
  "]": {
    "code": "BracketRight",
    "keyCode": 221,
    "text": "]"
  },
  "}": {
    "code": "BracketRight",
    "keyCode": 221,
    "text": "}",
    "shift": true
  },
  "\\": {
    "code": "Backslash",
    "keyCode": 220,
    "text": "\\"
  },
  "|": {
    "code": "Backslash",
    "keyCode": 220,
    "text": "|",
    "shift": true
  },
  ";": {
    "code": "Semicolon",
    "keyCode": 186,
    "text": ";"
  },
  ":": {
    "code": "Semicolon",
    "keyCode": 186,
    "text": ":",
    "shift": true
  },
  "'": {
    "code": "Quote",
    "keyCode": 222,
    "text": "'"
  },
  "\"": {
    "code": "Quote",
    "keyCode": 222,
    "text": "\"",
    "shift": true
  },
  ",": {
    "code": "Comma",
    "keyCode": 188,
    "text": ","
  },
  "<": {
    "code": "Comma",
    "keyCode": 188,
    "text": "<",
    "shift": true
  },
  ".": {
    "code": "Period",
    "keyCode": 190,
    "text": "."
  },
  ">": {
    "code": "Period",
    "keyCode": 190,
    "text": ">",
    "shift": true
  },
  "/": {
    "code": "Slash",
    "keyCode": 191,
    "text": "/"
  },
  "?": {
    "code": "Slash",
    "keyCode": 191,
    "text": "?",
    "shift": true
  },
  "Enter": {
    "code": "Enter",
    "keyCode": 13,
    "text": "\r"
  },
  "Tab": {
    "code": "Tab",
    "keyCode": 9
  },
  "Escape": {
    "code": "Escape",
    "keyCode": 27
  },
  "Backspace": {
    "code": "Backspace",
    "keyCode": 8
  },
  "Delete": {
    "code": "Delete",
    "keyCode": 46
  },
  "Space": {
    "key": " ",
    "code": "Space",
    "keyCode": 32,
    "text": " "
  },
  "ArrowUp": {
    "code": "ArrowUp",
    "keyCode": 38
  },
  "ArrowDown": {
    "code": "ArrowDown",
    "keyCode": 40
  },
  "ArrowLeft": {
    "code": "ArrowLeft",
    "keyCode": 37
  },
  "ArrowRight": {
    "code": "ArrowRight",
    "keyCode": 39
  },
  "Home": {
    "code": "Home",
    "keyCode": 36
  },
  "End": {
    "code": "End",
    "keyCode": 35
  },
  "PageUp": {
    "code": "PageUp",
    "keyCode": 33
  },
  "PageDown": {
    "code": "PageDown",
    "keyCode": 34
  },
  "Insert": {
    "code": "Insert",
    "keyCode": 45
  },
  "F1": {
    "code": "F1",
    "keyCode": 112
  },
  "F2": {
    "code": "F2",
    "keyCode": 113
  },
  "F3": {
    "code": "F3",
    "keyCode": 114
  },
  "F4": {
    "code": "F4",
    "keyCode": 115
  },
  "F5": {
    "code": "F5",
    "keyCode": 116
  },
  "F6": {
    "code": "F6",
    "keyCode": 117
  },
  "F7": {
    "code": "F7",
    "keyCode": 118
  },
  "F8": {
    "code": "F8",
    "keyCode": 119
  },
  "F9": {
    "code": "F9",
    "keyCode": 120
  },
  "F10": {
    "code": "F10",
    "keyCode": 121
  },
  "F11": {
    "code": "F11",
    "keyCode": 122
  },
  "F12": {
    "code": "F12",
    "keyCode": 123
  },
  "Shift": {
    "code": "ShiftLeft",
    "keyCode": 16
  },
  "Control": {
    "code": "ControlLeft",
    "keyCode": 17
  },
  "Alt": {
    "code": "AltLeft",
    "keyCode": 18
  },
  "Meta": {
    "code": "MetaLeft",
    "keyCode": 91
  }
};
