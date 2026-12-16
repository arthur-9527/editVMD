"""Session-local, opt-in image transport and temporal ordering check."""
from __future__ import annotations

import base64
import io
import random
import uuid


def make_sheet(cases: list[tuple[str, str]]) -> str:
    from PIL import Image, ImageDraw

    canvas = Image.new('RGB', (640, 160 * len(cases)), 'white')
    draw = ImageDraw.Draw(canvas)
    ink = '#183346'
    for row, (side, direction) in enumerate(cases):
        for col in range(4):
            x, y = 80 + col * 160, 54 + row * 160
            draw.rectangle((x-80, y-54, x+79, y+105), outline='#d5dde3')
            draw.text((x-72, y-48), f'{row+1}.{col+1}', fill=ink)
            draw.ellipse((x-14, y-33, x+14, y-5), outline=ink, width=3)
            for sign in (-1, 1):
                draw.ellipse((x+sign*5-2, y-22, x+sign*5+2, y-18), fill=ink)
                draw.line([(x, y+42), (x+sign*20, y+92)], fill=ink, width=5)
                # Front-facing character. Screen left is the character's right.
                moving = (sign == -1) == (side == 'right')
                step = (col if direction == 'up' else 3-col) if moving else 0
                dx, dy = [(23, 45), (44, 29), (51, -8), (32, -43)][step]
                draw.line([(x, y), (x+sign*17, y), (x+sign*dx, y+dy)], fill=ink, width=5)
            draw.line([(x, y-5), (x, y+42)], fill=ink, width=5)
    data = io.BytesIO()
    canvas.save(data, format='PNG')
    return base64.b64encode(data.getvalue()).decode('ascii')


class VisionProbe:
    def __init__(self):
        self.challenge = None
        self.cases = []
        self.results = []

    def status(self):
        return {'sheet': len(self.results) == 4 and all(r['passed'] for r in self.results),
                'results': self.results, 'video': False, 'evaluatedPose': 'unverified'}

    def start(self):
        self.__init__()
        cases = [(side, direction) for side in ('left', 'right') for direction in ('up', 'down')]
        random.SystemRandom().shuffle(cases)
        image = make_sheet(cases)
        self.cases = cases
        self.challenge = uuid.uuid4().hex
        return {'image_base64': image, 'note': f'challenge={self.challenge}。角色正对镜头，每行从左到右。用 vision_answer 依次报告四行的角色侧别、运动方向、证据列。看不见请返回空数组。'}

    def answer(self, challenge, answers):
        if not self.challenge or challenge != self.challenge:
            raise ValueError('盲测已失效')
        self.challenge = None
        if not isinstance(answers, list) or len(answers) != 4:
            return self.status()
        for row, ((side, direction), answer) in enumerate(zip(self.cases, answers), 1):
            entry = answer if isinstance(answer, dict) else {}
            self.results.append({'row': row, 'side': entry.get('side') == side,
                                 'direction': entry.get('direction') == direction,
                                 'evidence': entry.get('columns') == [1, 4]})
            result = self.results[-1]
            result['passed'] = result['side'] and result['direction'] and result['evidence']
        return self.status()
