# Sample project

The files the examples work on.

`effects/sparks.particle.json`:

```json
{
  "count": 12,
  "speed": 80
}
```

`locales/en.messages`:

```json
{
  "menu.quit": "Quit",
  "menu.start": "Start"
}
```

`prefabs/slime.prefab`:

```json
{
  "entities": {
    "body": {
      "Transform2D": {}
    },
    "eye": {
      "Transform2D": {
        "y": -6
      },
      "parent": "body"
    }
  },
  "root": "body"
}
```

`scenes/room.scene`:

```json
{
  "entities": {
    "flame": {
      "Transform2D": {
        "y": -10
      },
      "parent": "lamp"
    },
    "lamp": {
      "Sprite": {
        "layer": "ground"
      },
      "Transform2D": {
        "x": 40
      }
    },
    "slime": {
      "overrides": {
        "eye": {
          "Transform2D": {
            "x": 2
          }
        }
      },
      "prefab": "prefabs/slime"
    }
  }
}
```

`tables/weapons.csv`:

```json
{
  "fork": {
    "$row": 0,
    "id": "fork",
    "damage": 38
  },
  "ladle": {
    "$row": 1,
    "id": "ladle",
    "damage": 24
  }
}
```
