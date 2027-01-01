/**
 * NOVA-CM5 primers. The model reads one of these before the first byte of a file, so even a small
 * file starts with useful statistics. THESE STRINGS ARE PART OF THE FILE FORMAT: changing a single
 * character makes existing archives undecodable. Add new ids instead of editing old ones.
 */
const ENGLISH = `The first thing to know is that the information in this document is provided for the people who use it. It is not intended to be a complete description of the system, but it should give you an understanding of how the different parts work together. If you have any questions about the application, please contact our support team and we will be happy to help you. In addition, there are a number of other resources available on the website, including the user guide, the frequently asked questions, and the community forum. Because of this, we recommend that you read through the following sections carefully before you continue. However, some of the features may not be available in your version. For example, when you create a new project, the program will automatically save your settings so that they can be used again later. This means that you do not have to enter the same data every time. "I don't think so," she said, "but we could try it tomorrow." He was one of those who had been there before, and they were not going to let him forget it. After all, what would have happened if nobody had noticed? All rights reserved. Copyright (c) 2024. Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files, to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED. Monday, Tuesday, Wednesday, Thursday, Friday, Saturday, Sunday; January, February, March, April, May, June, July, August, September, October, November, December. The government, the company, the university and the development of the international management program.
`;

const CODE = `import React, { useState, useEffect, useCallback, useRef } from "react";
import { createRoot } from "react-dom/client";
export interface Props { name: string; value?: number; onChange: (value: string) => void; }
export default function App({ name, value = 0 }: Props) {
  const [state, setState] = useState<string | null>(null);
  useEffect(() => { if (!state) return; const id = setTimeout(() => setState(null), 1000); return () => clearTimeout(id); }, [state]);
  return (<div className="flex items-center justify-between" onClick={() => setState(name)}>{state}</div>);
}
module.exports = { entry: "./src/index.js" };
for (let i = 0; i < items.length; i++) { const item = items[i]; if (item === undefined || item === null) { continue; } else { result.push(item); } }
async function fetchData(url) { try { const response = await fetch(url); if (!response.ok) throw new Error(\`HTTP \${response.status}\`); return await response.json(); } catch (error) { console.error(error); return false; } }
class Node(object):
    def __init__(self, name, children=None):
        self.name = name
        self.children = children or []

    def __repr__(self):
        return "Node(%s)" % self.name

if __name__ == "__main__":
    import os, sys
    for path in sys.argv[1:]:
        with open(path, "r", encoding="utf-8") as f:
            print(f.read())
#include <stdio.h>
#include <stdlib.h>
#define MAX_SIZE 1024
static int compare(const void *a, const void *b) { return *(const int *)a - *(const int *)b; }
int main(int argc, char **argv) { unsigned char buffer[MAX_SIZE]; size_t len = 0; if (argc < 2) { fprintf(stderr, "usage: %s file\\n", argv[0]); return 1; } return 0; }
public class Main { private final String value; public static void main(String[] args) { System.out.println("Hello"); } @Override public String toString() { return this.value; } }
SELECT id, name, created_at FROM users WHERE active = 1 ORDER BY created_at DESC LIMIT 100;
CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, total DECIMAL(10,2), status VARCHAR(32));
INSERT INTO orders (id, user_id, total, status) VALUES (1, 42, 19.99, 'pending');
`;

const MARKUP = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Home</title>
  <link rel="stylesheet" href="styles.css" />
  <script type="module" src="/src/main.js"></script>
</head>
<body>
  <div id="root" class="container"><h1>Title</h1><p>Paragraph with a <a href="https://www.example.com/index.html">link</a>.</p><ul><li></li></ul><table><tr><td></td></tr></table><img src="image.png" alt="" width="100" height="100" /></div>
</body>
</html>
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/></svg>
.container { display: flex; flex-direction: column; margin: 0 auto; padding: 16px; max-width: 1200px; background-color: #ffffff; color: #333333; font-family: sans-serif; font-size: 14px; border-radius: 8px; }
{"name":"package","version":"1.0.0","description":"","main":"index.js","scripts":{"dev":"vite","build":"vite build","test":"jest"},"dependencies":{"react":"^19.0.0"},"license":"MIT"}
[
  {
    "id": 1,
    "name": "Alice",
    "email": "alice@example.com",
    "active": true,
    "tags": [],
    "created_at": "2024-01-01T00:00:00Z",
    "updated_at": null
  }
]
2024-01-15 12:34:56 INFO  [main] Server started on port 8080
2024-01-15 12:34:57 DEBUG [worker-1] Request GET /api/users 200 12ms
2024-01-15 12:34:58 WARN  [worker-2] Connection timeout, retrying
2024-01-15 12:34:59 ERROR [worker-3] Failed to process request: invalid token
id,name,email,date,amount,status
1,John Smith,john@example.com,2024-03-01,100.00,completed
# Heading
## Usage
- item **bold** \`code\`
`;

/** id 0 = no primer */
export const PRIMERS: string[] = ["", ENGLISH, CODE, MARKUP, MARKUP + CODE + ENGLISH];

const cache: Uint8Array[] = [];
export function primerBytes(id: number): Uint8Array {
  if (id < 0 || id >= PRIMERS.length) throw new Error("Unknown primer " + id);
  return (cache[id] ??= new TextEncoder().encode(PRIMERS[id]));
}
